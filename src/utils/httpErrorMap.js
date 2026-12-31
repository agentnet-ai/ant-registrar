const IDENTITY_ERROR_MAP = {
  OWNER_SLUG_REQUIRED: 400,
  OWNER_SLUG_INVALID: 400,
  OWNER_ID_REQUIRED: 400,
  OWNER_ID_INVALID: 400,
  OWNER_REF_REQUIRED: 400,
  OWNER_REF_MISMATCH: 400,
  OWNER_NOT_FOUND: 404,
  OWNER_PRINCIPAL_INVALID: 400,
  NODE_NOT_FOUND: 404,
  INVALID_REQUEST: 400,
  // Registrar mutations (ANR-002)
  NODE_ID_NOT_ALLOWED: 400,
  INVALID_STATE: 400,
  REASON_CODE_REQUIRED: 400,
  INVALID_REASON: 400,
  REGISTRAR_AUTH_REQUIRED: 401,
  OWNER_SCOPE_MISMATCH: 403,
  OWNER_NOT_ACTIVE: 403,
  INVALID_TRANSITION: 409,
  TRANSITION_CONFLICT: 409,
  // Registrations (ANR-005)
  REGISTRATION_INVALID: 400,
  REGISTRATION_EXPIRED: 400,
  SYNTHETIC_MARKING_REQUIRED: 400,
  ENVIRONMENT_NOT_ALLOWED: 403,
  REPRESENTATIVE_NOT_AUTHORIZED: 403,
  REPRESENTATIVE_APPROVAL_INVALID: 403,
  KEY_PROOF_INVALID: 403,
  AGENT_NOT_FOUND: 404,
  APPROVAL_KEY_NOT_FOUND: 404,
  PRINCIPAL_NOT_REGISTERED: 409,
  PRINCIPAL_ALREADY_REGISTERED: 409,
  KEY_ALREADY_REGISTERED: 409,
  REGISTRATION_CONFLICT: 409,
};

const sendMappedError = (res, err, mappings = IDENTITY_ERROR_MAP) => {
  const status = mappings[err.code] || 500;

  if (status >= 500) {
    // Internal details (SQL text, driver errors) are logged, never returned.
    console.error(`[${status}] ${err.code || ''} ${err.message}`);
    return res.status(status).json({ error: 'Internal registrar error', code: 'INTERNAL_ERROR' });
  }

  res.status(status).json({
    error: err.message,
    code: err.code,
    ...(Array.isArray(err.errors) ? { errors: err.errors } : {}),
  });
};

module.exports = { sendMappedError, IDENTITY_ERROR_MAP };
