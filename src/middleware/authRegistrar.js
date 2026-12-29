// src/middleware/authRegistrar.js
//
// Authenticates registrar mutations and establishes the caller's owner
// authority scope from an owner-bound `antrk_` key. Handlers MUST take the
// effective owner from req.registrarAuth, never from the request body.
//
// Ported from ant-resolver-public src/middleware/authPublisher.js:
//   * one generic 401 for every credential failure (reason never disclosed);
//   * a datastore failure is 503, never misreported as a credential problem;
//   * no shared-token or unauthenticated fallback of any kind.
// Credentials are never logged.

'use strict';

const db = require('../db');
const { authenticate } = require('../services/registrarKeyService');

function bearerToken(header) {
  if (typeof header !== 'string') return null;
  const parts = header.trim().split(/\s+/);
  if (parts.length === 2 && /^Bearer$/i.test(parts[0])) return parts[1];
  return null;
}

function unauthorized(res) {
  return res.status(401).json({
    error: 'A valid owner-bound registrar key is required: "Authorization: Bearer antrk_<key_id>_<secret>"',
    code: 'REGISTRAR_AUTH_REQUIRED',
  });
}

async function authRegistrar(req, res, next) {
  const credential = bearerToken(req.headers.authorization);
  if (!credential) return unauthorized(res);

  let auth;
  try {
    auth = await authenticate((sql, params) => db.getPool().query(sql, params), credential);
  } catch (err) {
    console.error('[auth] registrar authentication unavailable:', err.code || err.message);
    return res.status(503).json({
      error: 'Registrar authentication is temporarily unavailable',
      code: 'REGISTRAR_AUTH_UNAVAILABLE',
    });
  }
  if (!auth) return unauthorized(res);

  req.registrarAuth = auth;
  return next();
}

module.exports = authRegistrar;
