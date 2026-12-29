// src/services/credentialScheme.js
//
// Owner-bound bearer credential material: generation, parsing, hashing and
// timing-safe verification. Pure (no I/O), parameterized by prefix.
//
// Ported from ant-resolver-public src/services/publisherKeyService.js (the
// `antpk_` publisher key scheme, commit 695b0be) with identical cryptographic
// choices; only the persistence half is registrar-specific (registrarKeyService).
//
// Credential format:   <prefix>_<key_id>_<secret>
//   key_id — non-secret lookup handle, 12 random bytes as 24 lowercase hex.
//   secret — 32 random bytes (256 bits), base64url (43 chars).
//
// Only `sha256$<hex>` of the secret is stored. A plain SHA-256 is appropriate
// because the secret is full-entropy random material, not a password: there is
// nothing to dictionary-attack, so a slow KDF adds no security.
//
// This module never logs a credential, a secret, or a stored hash.

'use strict';

const crypto = require('crypto');

const KEY_ID_BYTES = 12;
const SECRET_BYTES = 32;
const HASH_ALGORITHM = 'sha256';
const KEY_ID_HEX_LENGTH = KEY_ID_BYTES * 2;
const SECRET_B64URL_LENGTH = Math.ceil((SECRET_BYTES * 4) / 3);
const KEY_ID_RE = new RegExp(`^[0-9a-f]{${KEY_ID_HEX_LENGTH}}$`);

function hashSecret(secret) {
  const digest = crypto.createHash(HASH_ALGORITHM).update(String(secret), 'utf8').digest('hex');
  return `${HASH_ALGORITHM}$${digest}`;
}

/** Timing-safe check of a secret against a stored hash; fails closed on anything malformed. */
function verifySecret(secret, storedHash) {
  if (typeof storedHash !== 'string' || storedHash === '') return false;
  const sep = storedHash.indexOf('$');
  if (sep <= 0) return false;
  const algorithm = storedHash.slice(0, sep);
  const expectedHex = storedHash.slice(sep + 1);
  if (algorithm !== HASH_ALGORITHM) return false;
  if (!/^[0-9a-f]+$/i.test(expectedHex)) return false;

  let expected;
  let actual;
  try {
    expected = Buffer.from(expectedHex, 'hex');
    actual = crypto.createHash(HASH_ALGORITHM).update(String(secret), 'utf8').digest();
  } catch {
    return false;
  }
  if (expected.length === 0 || expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function createCredentialScheme(prefix) {
  if (!/^[a-z]{2,16}$/.test(prefix)) throw new Error('credential prefix must be 2-16 lowercase letters');

  // Anchored, fixed-width parse: the key_id group cannot cross the separator
  // and the secret group cannot absorb trailing structure. Never split on '_'
  // (base64url secrets contain '_' and '-').
  const credentialRe = new RegExp(
    `^${prefix}_([0-9a-f]{${KEY_ID_HEX_LENGTH}})_([A-Za-z0-9_-]{${SECRET_B64URL_LENGTH}})$`,
  );

  // Hash of a value no caller can present: keeps the work for an unknown key
  // comparable to the work for a known key with a wrong secret.
  const dummyHash = hashSecret(crypto.randomBytes(SECRET_BYTES).toString('base64url'));

  return Object.freeze({
    prefix,
    generate() {
      const keyId = crypto.randomBytes(KEY_ID_BYTES).toString('hex');
      const secret = crypto.randomBytes(SECRET_BYTES).toString('base64url');
      return { keyId, secretHash: hashSecret(secret), credential: `${prefix}_${keyId}_${secret}` };
    },
    /** Returns { keyId, secret } or null. Callers treat null as an auth failure. */
    parse(raw) {
      if (typeof raw !== 'string') return null;
      const m = credentialRe.exec(raw.trim());
      return m ? { keyId: m[1], secret: m[2] } : null;
    },
    verify: verifySecret,
    burnComparison(secret) {
      verifySecret(secret, dummyHash);
    },
    isKeyId(value) {
      return typeof value === 'string' && KEY_ID_RE.test(value);
    },
  });
}

module.exports = {
  createCredentialScheme,
  hashSecret,
  verifySecret,
  KEY_ID_HEX_LENGTH,
  SECRET_B64URL_LENGTH,
};
