const test = require('node:test');
const assert = require('node:assert/strict');
const { createCredentialScheme, hashSecret, verifySecret } = require('../src/services/credentialScheme');
const { scheme } = require('../src/services/registrarKeyService');

test('registrar credentials use the antrk prefix and round-trip through parse/verify', () => {
  const g = scheme.generate();
  assert.match(g.credential, /^antrk_[0-9a-f]{24}_[A-Za-z0-9_-]{43}$/);
  const p = scheme.parse(g.credential);
  assert.equal(p.keyId, g.keyId);
  assert.equal(scheme.verify(p.secret, g.secretHash), true);
  assert.match(g.secretHash, /^sha256\$[0-9a-f]{64}$/);
  assert.ok(!g.secretHash.includes(p.secret), 'secret is never stored');
});

test('every generated credential is unique', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i += 1) seen.add(scheme.generate().credential);
  assert.equal(seen.size, 500);
});

test('malformed or foreign credentials do not parse', () => {
  const g = scheme.generate();
  const publisherStyle = g.credential.replace(/^antrk_/, 'antpk_');
  for (const bad of [
    undefined, null, 42, '', '   ', 'antrk_', publisherStyle,
    `${g.credential}x`, g.credential.slice(0, -1), g.credential.toUpperCase(),
    `antrk_${'g'.repeat(24)}_${'a'.repeat(43)}`, `Bearer ${g.credential}`,
  ]) {
    assert.equal(scheme.parse(bad), null, String(bad));
  }
});

test('verification fails closed on wrong secrets and malformed hashes', () => {
  const g = scheme.generate();
  const { secret } = scheme.parse(g.credential);
  assert.equal(verifySecret(`${secret}x`, g.secretHash), false);
  for (const h of [null, '', 'sha256$', 'md5$abcd', 'nodollar', 'sha256$zz', `sha256$${'a'.repeat(62)}`]) {
    assert.equal(verifySecret(secret, h), false, String(h));
  }
  assert.equal(verifySecret(secret, hashSecret(secret)), true);
});

test('prefix is validated', () => {
  assert.throws(() => createCredentialScheme('Bad_Prefix'));
  assert.equal(createCredentialScheme('antpk').prefix, 'antpk');
});
