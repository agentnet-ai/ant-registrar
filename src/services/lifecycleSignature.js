// lifecycleSignature.js — ANS lifecycle feed message authentication (ANR-003).
//
// SHARED CONTRACT FILE. Byte-identical copies live in:
//   ant-registrar/src/services/lifecycleSignature.js        (signer + verifier)
//   ant-resolver-public/src/services/lifecycleSignature.js  (signer + verifier)
//   ant-resolver-sandbox/src/services/lifecycleSignature.js (signer + verifier)
// Change all three together; see ant-registrar docs/LIFECYCLE_CONTRACT.md.
//
// Scheme: HMAC-SHA256 over `${t}.${purpose}:${message}` with a per-subscriber
// shared secret, sent as the header `x-ans-signature: t=<unix ms>,v1=<hex>`.
//   * purpose binds a signature to one use (a signed push body cannot be
//     replayed as a feed read, or vice versa);
//   * t bounds replay to TOLERANCE_MS. Replaying a fresh, valid message is
//     harmless: lifecycle application is idempotent and monotonic.
// Secrets are read by the caller from configuration; this module never logs
// or returns them.

'use strict';

const crypto = require('crypto');

const SIGNATURE_HEADER = 'x-ans-signature';
const SUBSCRIPTION_HEADER = 'x-ans-lifecycle-subscription';
const TOLERANCE_MS = 5 * 60 * 1000;
const MIN_SECRET_LENGTH = 32;
const PURPOSE_PUSH = 'lifecycle-push';
const PURPOSE_FEED = 'lifecycle-feed';

const usableSecret = (secret) => typeof secret === 'string' && secret.length >= MIN_SECRET_LENGTH;

function digest(secret, t, purpose, message) {
  return crypto.createHmac('sha256', secret).update(`${t}.${purpose}:${message}`).digest('hex');
}

/** Returns the header value. Throws if the secret is unusable. */
function sign(secret, purpose, message, now = Date.now()) {
  if (!usableSecret(secret)) {
    const e = new Error(`lifecycle signing secret must be at least ${MIN_SECRET_LENGTH} characters`);
    e.code = 'LIFECYCLE_SECRET_UNUSABLE';
    throw e;
  }
  const t = Math.floor(now);
  return `t=${t},v1=${digest(secret, t, purpose, message)}`;
}

/** Canonical message for a feed read, so proxies and URL encoding cannot change it. */
function feedMessage(subscription, after, limit) {
  return `${subscription}:${after}:${limit}`;
}

/** Returns { ok: true } or { ok: false, reason }. Constant-time comparison. */
function verify(secret, purpose, message, header, now = Date.now()) {
  if (!usableSecret(secret)) return { ok: false, reason: 'SECRET_UNAVAILABLE' };
  const m = /^t=(\d{10,16}),v1=([0-9a-f]{64})$/.exec(String(header || ''));
  if (!m) return { ok: false, reason: 'SIGNATURE_MALFORMED' };
  const t = Number(m[1]);
  if (!Number.isSafeInteger(t) || Math.abs(now - t) > TOLERANCE_MS) {
    return { ok: false, reason: 'SIGNATURE_EXPIRED' };
  }
  const expected = Buffer.from(digest(secret, t, purpose, message), 'hex');
  const given = Buffer.from(m[2], 'hex');
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'SIGNATURE_INVALID' };
  }
  return { ok: true };
}

module.exports = {
  SIGNATURE_HEADER,
  SUBSCRIPTION_HEADER,
  TOLERANCE_MS,
  MIN_SECRET_LENGTH,
  PURPOSE_PUSH,
  PURPOSE_FEED,
  sign,
  verify,
  feedMessage,
};
