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
  let state = {
    owners: [], owner_aliases: [], nodes: [], audit_log: [], registrar_keys: [], seq: 0,
    lifecycle_events: [], feed_head: 0, lifecycle_subscriptions: [],
    principal_registrations: [], agent_registrations: [], registration_keys: [],
    execution_ledgers: [], agent_ledger_assignments: [],
  };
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
    if (sql === 'SELECT owner_id, owner_principal_id, owner_slug, display_name, status FROM owners WHERE owner_principal_id = ?') {
      return [state.owners.filter((o) => o.owner_principal_id === params[0]).map(clone)];
    }
    if (/^SELECT owner_id,( owner_principal_id,)? owner_slug(, display_name, status)? FROM owners WHERE owner_id = \?( LIMIT 1)?$/.test(sql)) {
      const o = ownerById(params[0]);
      return [o ? [clone(o)] : []];
    }

    // ── registrar_keys ──
    if (sql.startsWith('SELECT k.key_id, k.secret_hash, k.status, k.owner_id, o.owner_slug, o.owner_principal_id, o.status AS owner_status')) {
      const k = state.registrar_keys.find((r) => r.key_id === params[0]);
      if (!k) return [[]];
      const o = ownerById(k.owner_id);
      return [[{ ...clone(k), owner_slug: o.owner_slug, owner_principal_id: o.owner_principal_id, owner_status: o.status }]];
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
      state.nodes.push({ id, owner_id, state: 'Active', state_reason: null, created_at: new Date().toISOString(), state_changed_at: null, lifecycle_version: 1 });
      return [{ affectedRows: 1 }];
    }
    if (sql === 'SELECT id, owner_id, state, lifecycle_version FROM nodes WHERE id = ? AND owner_id = ? FOR UPDATE') {
      return [state.nodes.filter((n) => n.id === params[0] && Number(n.owner_id) === Number(params[1])).map(clone)];
    }
    if (sql.startsWith('UPDATE nodes SET state = ?, state_reason = ?, state_changed_at = NOW(), lifecycle_version = ? WHERE id = ? AND owner_id = ? AND state = ?')) {
      const [newState, reason, version, id, owner, prior] = params;
      const n = state.nodes.find((r) => r.id === id && Number(r.owner_id) === Number(owner) && r.state === prior);
      // Mirrors the migration 004/006 triggers.
      if (n && n.state === 'Revoked' && newState !== 'Revoked') throw Object.assign(new Error('Revoked is terminal'), { code: 'ER_SIGNAL_EXCEPTION' });
      if (n && version < n.lifecycle_version) throw Object.assign(new Error('lifecycle_version is monotonic'), { code: 'ER_SIGNAL_EXCEPTION' });
      if (n) Object.assign(n, { state: newState, state_reason: reason, state_changed_at: new Date().toISOString(), lifecycle_version: version });
      return [{ affectedRows: n ? 1 : 0 }];
    }
    if (sql.startsWith('SELECT n.id,') && sql.includes('FROM nodes n JOIN owners o ON o.owner_id = n.owner_id')) {
      const ids = sql.includes('WHERE n.id IN') ? params : [params[0]];
      return [state.nodes.filter((n) => ids.includes(n.id)).map((n) => ({ ...clone(n), owner_slug: ownerById(n.owner_id).owner_slug, owner_principal_id: ownerById(n.owner_id).owner_principal_id }))];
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

    // ── lifecycle feed (migration 006) ──
    if (/^SELECT last_seq FROM lifecycle_feed_head WHERE id = 1( FOR UPDATE)?$/.test(sql)) {
      return [[{ last_seq: state.feed_head }]];
    }
    if (sql === 'UPDATE lifecycle_feed_head SET last_seq = ? WHERE id = 1') {
      state.feed_head = Number(params[0]);
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('INSERT INTO lifecycle_events')) {
      const [feed_seq, node_id, owner_id, event_type, prior_state, lifecycle_state, lifecycle_version, reason_code, ledger_id] = params;
      if (state.lifecycle_events.some((e) => e.feed_seq === feed_seq || (e.node_id === node_id && e.lifecycle_version === lifecycle_version))) {
        throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
      }
      state.lifecycle_events.push({ feed_seq, node_id, owner_id, event_type, prior_state, lifecycle_state, lifecycle_version, reason_code, ledger_id, changed_at: new Date().toISOString() });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT e.feed_seq, e.node_id, e.owner_id, o.owner_principal_id, e.event_type, e.prior_state, e.lifecycle_state, e.lifecycle_version, e.reason_code, e.ledger_id, e.changed_at FROM lifecycle_events e LEFT JOIN owners o ON o.owner_id = e.owner_id WHERE e.feed_seq > ? AND e.feed_seq <= ? ORDER BY e.feed_seq ASC LIMIT ?')) {
      const [after, head, limit] = params.map(Number);
      return [state.lifecycle_events.filter((e) => e.feed_seq > after && e.feed_seq <= head).sort((a, b) => a.feed_seq - b.feed_seq).slice(0, limit)
        .map((e) => ({ ...clone(e), owner_principal_id: (ownerById(e.owner_id) || {}).owner_principal_id || null }))];
    }

    // ── lifecycle_subscriptions ──
    if (sql.startsWith("SELECT id, name, endpoint_url, secret_ref, delivered_seq, attempts FROM lifecycle_subscriptions WHERE status = 'active' AND (next_attempt_at IS NULL OR next_attempt_at <= NOW(3))")) {
      const now = Date.now();
      return [state.lifecycle_subscriptions.filter((r) => r.status === 'active' && (r.next_attempt_at == null || r.next_attempt_at <= now)).map(clone)];
    }
    if (sql === "SELECT id, secret_ref FROM lifecycle_subscriptions WHERE name = ? AND status = 'active' LIMIT 1") {
      return [state.lifecycle_subscriptions.filter((r) => r.name === params[0] && r.status === 'active').map(clone)];
    }
    if (sql.startsWith('UPDATE lifecycle_subscriptions SET attempts = attempts + 1')) {
      const [code, micros, id] = params;
      const r = state.lifecycle_subscriptions.find((x) => x.id === id);
      if (r) Object.assign(r, { attempts: r.attempts + 1, last_error: code, last_attempt_at: Date.now(), next_attempt_at: Date.now() + Number(micros) / 1000 });
      return [{ affectedRows: r ? 1 : 0 }];
    }
    if (sql.startsWith('UPDATE lifecycle_subscriptions SET delivered_seq = ?, attempts = 0')) {
      const [ack, id] = params;
      const r = state.lifecycle_subscriptions.find((x) => x.id === id);
      if (r) Object.assign(r, { delivered_seq: Number(ack), attempts: 0, next_attempt_at: null, last_error: null, last_success_at: Date.now() });
      return [{ affectedRows: r ? 1 : 0 }];
    }
    if (sql === 'UPDATE lifecycle_subscriptions SET last_pull_at = NOW(3) WHERE id = ?') {
      const r = state.lifecycle_subscriptions.find((x) => x.id === params[0]);
      if (r) r.last_pull_at = Date.now();
      return [{ affectedRows: r ? 1 : 0 }];
    }

    // ── registrations (migration 008) ──
    const insert = (table, uniques) => {
      const cols = /\(([^)]*)\) VALUES/.exec(sql)[1].split(',').map((c) => c.trim());
      const row = Object.fromEntries(cols.map((c, i) => [c, params[i]]));
      for (const u of uniques) {
        if (state[table].some((r) => u.every((c) => r[c] === row[c]))) {
          throw Object.assign(new Error(`Duplicate entry for key '${table}.uq'`), { code: 'ER_DUP_ENTRY' });
        }
      }
      state[table].push(row);
      return [{ affectedRows: 1 }];
    };
    // ── ledger governance (migration 010) ──
    if (sql === "SELECT ledger_id FROM execution_ledgers WHERE is_default = 1 AND status = 'active' FOR SHARE") return [state.execution_ledgers.filter((l) => l.is_default).map(clone)];
    if (sql.startsWith('INSERT INTO agent_ledger_assignments')) return insert('agent_ledger_assignments', [['agent_id', 'version']]);
    if (/^SELECT version, ledger_id, handover_digest, assigned_at FROM agent_ledger_assignments WHERE agent_id = \? ORDER BY version DESC LIMIT 1( FOR UPDATE)?$/.test(sql)) {
      return [state.agent_ledger_assignments.filter((a) => a.agent_id === params[0]).sort((a, b) => b.version - a.version).slice(0, 1).map((a) => ({ assigned_at: new Date().toISOString(), ...clone(a) }))];
    }
    // ── principal governance (migration 009) ──
    if (sql === 'SELECT owner_id, owner_principal_id, status, principal_version FROM owners WHERE owner_id = ? FOR UPDATE') {
      const o = ownerById(params[0]);
      return [o ? [{ owner_id: o.owner_id, owner_principal_id: o.owner_principal_id, status: o.status, principal_version: o.principal_version || 0 }] : []];
    }
    if (sql === 'UPDATE owners SET status = ?, principal_version = ? WHERE owner_id = ?') {
      const [status, version, id] = params;
      const o = ownerById(id);
      if (version !== (o.principal_version || 0) + 1) throw Object.assign(new Error('principal_version is monotonic'), { code: 'ER_SIGNAL_EXCEPTION' });
      Object.assign(o, { status, principal_version: version });
      return [{ affectedRows: 1 }];
    }
    if (sql === "SELECT id, key_id, holder_id, public_key_x, status FROM registration_keys WHERE principal_id = ? AND holder_type = 'representative' ORDER BY id"
      || sql === "SELECT key_id, holder_id, status, created_at, revoked_at FROM registration_keys WHERE principal_id = ? AND holder_type = 'representative' ORDER BY id") {
      return [state.registration_keys.map((r, i) => ({ created_at: new Date().toISOString(), revoked_at: null, ...r, id: i + 1 }))
        .filter((r) => r.principal_id === params[0] && r.holder_type === 'representative').map(clone)];
    }
    if (sql === "UPDATE registration_keys SET status = 'revoked', revoked_at = NOW(3) WHERE id = ? AND status = 'active'") {
      const k = state.registration_keys[params[0] - 1];
      if (!k || k.status !== 'active') return [{ affectedRows: 0 }];
      Object.assign(k, { status: 'revoked', revoked_at: new Date().toISOString() });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('INSERT INTO principal_registrations')) return insert('principal_registrations', [['principal_id'], ['owner_id'], ['request_digest']]);
    if (sql.startsWith('INSERT INTO agent_registrations')) return insert('agent_registrations', [['agent_id'], ['node_id'], ['request_digest']]);
    if (sql.startsWith('INSERT INTO registration_keys')) {
      const r = insert('registration_keys', [['public_key_x'], ['principal_id', 'key_id']]);
      state.registration_keys.at(-1).status = 'active';
      return r;
    }
    if (sql === 'SELECT request_digest, record_json, record_digest FROM principal_registrations WHERE principal_id = ?') {
      return [state.principal_registrations.filter((r) => r.principal_id === params[0]).map(clone)];
    }
    if (/^SELECT key_id, holder_id, public_key_x FROM registration_keys|^SELECT holder_id, key_id, public_key_x FROM registration_keys/.test(sql)) {
      return [state.registration_keys.filter((r) => r.principal_id === params[0] && r.holder_type === 'representative' && r.status === 'active').map(clone)];
    }
    if (sql.startsWith('SELECT a.record_json, a.record_digest, a.principal_id')) {
      const byRequest = sql.includes('a.request_digest = ?');
      return [state.agent_registrations
        .filter((r) => (byRequest ? r.request_digest : r.agent_id) === params[0] && (params.length < 2 || r.principal_id === params[1]))
        .map((r) => {
          const n = state.nodes.find((x) => x.id === r.node_id);
          const o = ownerById(n.owner_id);
          return { ...clone(r), state: n.state, lifecycle_version: n.lifecycle_version, owner_status: o.status, owner_principal_id: o.owner_principal_id };
        })];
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
      // Migration 007 trigger: every owner gets a Registrar-issued principal id.
      state.owners.push({ owner_id, owner_principal_id: require('crypto').randomUUID(), owner_slug, display_name: owner_slug, status });
    },
    addSubscription({ name, endpoint_url, secret_ref, status = 'active', delivered_seq = 0 }) {
      const id = state.lifecycle_subscriptions.length + 1;
      state.lifecycle_subscriptions.push({ id, name, endpoint_url, secret_ref, status, delivered_seq, attempts: 0, next_attempt_at: null, last_error: null, last_success_at: null, last_pull_at: null });
      return id;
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
