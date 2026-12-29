// src/services/registrarKeyService.js
//
// Owner-bound registrar credentials (`antrk_<key_id>_<secret>`).
//
// Every credential is permanently bound to exactly one owner_id. Authentication
// — never caller-supplied request content — establishes the owner authority
// scope for every registrar mutation (node issuance, lifecycle transitions).
//
// Keys are issued and revoked only by an operator with database access, via
// scripts/registrar-key.js. There is deliberately no HTTP route that issues
// keys or creates owners: the registrar's trust root stays out of band.
//
// Persistence counterpart of credentialScheme.js; mirrors the persistence half
// of ant-resolver-public publisherKeyService.js against `registrar_keys`.

'use strict';

const { createCredentialScheme, KEY_ID_HEX_LENGTH } = require('./credentialScheme');

const scheme = createCredentialScheme('antrk');
const STATUS_ACTIVE = 'active';
const STATUS_REVOKED = 'revoked';

function fail(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/**
 * Authenticate a raw bearer credential. Returns
 * { method, keyId, ownerId, ownerSlug, ownerStatus } or null for EVERY failure
 * (missing, malformed, unknown, revoked, wrong secret). Callers must give one
 * generic response and never disclose which.
 */
async function authenticate(queryFn, raw) {
  const parsed = scheme.parse(raw);
  if (!parsed) return null;

  const [rows] = await queryFn(
    `SELECT k.key_id, k.secret_hash, k.status, k.owner_id, o.owner_slug, o.owner_principal_id, o.status AS owner_status
       FROM registrar_keys k
       JOIN owners o ON o.owner_id = k.owner_id
      WHERE k.key_id = ?
      LIMIT 1`,
    [parsed.keyId],
  );
  const row = rows && rows.length ? rows[0] : null;

  if (!row || String(row.status).trim().toLowerCase() !== STATUS_ACTIVE) {
    scheme.burnComparison(parsed.secret);
    return null;
  }
  if (!scheme.verify(parsed.secret, row.secret_hash)) return null;
  if (row.owner_id == null) return null;

  // Best-effort bookkeeping, only after the secret is verified.
  try {
    await queryFn(`UPDATE registrar_keys SET last_used_at = NOW() WHERE key_id = ?`, [parsed.keyId]);
  } catch {
    /* never turns a valid authentication into a rejection */
  }

  return {
    method: 'registrar_key',
    keyId: parsed.keyId,
    ownerId: Number(row.owner_id),
    ownerSlug: row.owner_slug,
    ownerPrincipalId: row.owner_principal_id || null,
    ownerStatus: row.owner_status,
  };
}

/** Resolve an owner by explicit id or exact canonical slug; never guesses. */
async function resolveOwnerForKey(queryFn, { ownerId, ownerSlug }) {
  let rows;
  if (ownerId != null && String(ownerId).trim() !== '') {
    [rows] = await queryFn(`SELECT owner_id, owner_slug FROM owners WHERE owner_id = ? LIMIT 1`, [ownerId]);
  } else if (ownerSlug != null && String(ownerSlug).trim() !== '') {
    [rows] = await queryFn(`SELECT owner_id, owner_slug FROM owners WHERE owner_slug = ? LIMIT 1`, [
      String(ownerSlug).trim(),
    ]);
  } else {
    throw fail('MISSING_OWNER', 'an explicit owner_id or owner_slug is required');
  }
  if (!rows || rows.length === 0) throw fail('UNKNOWN_OWNER', 'owner is not a known owner scope');
  return { ownerId: Number(rows[0].owner_id), ownerSlug: rows[0].owner_slug };
}

/** Issue an active key bound to one owner. The credential is returned exactly once. */
async function issueKey(queryFn, { ownerId, ownerSlug, label }) {
  const owner = await resolveOwnerForKey(queryFn, { ownerId, ownerSlug });
  const generated = scheme.generate();
  const cleanLabel = label != null && String(label).trim() !== '' ? String(label).trim().slice(0, 255) : null;
  await queryFn(
    `INSERT INTO registrar_keys (key_id, secret_hash, owner_id, label, status, created_at)
     VALUES (?, ?, ?, ?, '${STATUS_ACTIVE}', NOW())`,
    [generated.keyId, generated.secretHash, owner.ownerId, cleanLabel],
  );
  return { keyId: generated.keyId, credential: generated.credential, ...owner, label: cleanLabel };
}

/** Revoke by non-secret key_id. Idempotent. */
async function revokeKey(queryFn, keyId) {
  const id = typeof keyId === 'string' ? keyId.trim() : '';
  if (!scheme.isKeyId(id)) {
    throw fail('INVALID_KEY_ID', `key_id must be exactly ${KEY_ID_HEX_LENGTH} lowercase hex characters`);
  }
  const [rows] = await queryFn(`SELECT key_id, owner_id FROM registrar_keys WHERE key_id = ? LIMIT 1`, [id]);
  if (!rows || rows.length === 0) throw fail('UNKNOWN_KEY', 'no registrar key with that key_id');
  const [result] = await queryFn(
    `UPDATE registrar_keys SET status = '${STATUS_REVOKED}', revoked_at = NOW()
      WHERE key_id = ? AND status <> '${STATUS_REVOKED}'`,
    [id],
  );
  return { keyId: id, ownerId: Number(rows[0].owner_id), alreadyRevoked: !(result && result.affectedRows > 0) };
}

/** List keys without any secret material. */
async function listKeys(queryFn, { ownerId } = {}) {
  const where = ownerId != null ? 'WHERE k.owner_id = ?' : '';
  const [rows] = await queryFn(
    `SELECT k.key_id, k.owner_id, o.owner_slug, k.label, k.status, k.created_at, k.last_used_at, k.revoked_at
       FROM registrar_keys k JOIN owners o ON o.owner_id = k.owner_id ${where}
      ORDER BY k.created_at`,
    ownerId != null ? [ownerId] : [],
  );
  return rows;
}

module.exports = { scheme, authenticate, issueKey, revokeKey, listKeys, STATUS_ACTIVE, STATUS_REVOKED };
