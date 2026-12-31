// test/helpers/http.js — boot the real Express app against a fake pool.
'use strict';

const db = require('../../src/db');
const app = require('../../src/app');
const { createFakeDb } = require('./fakeDb');

/**
 * Seeds two owners (1 = ant-worker, 2 = rival) with one key each, and returns
 * { fake, call, keyA, keyB, close }. `call(method, path, { body, token })`.
 */
async function startRegistrar() {
  const fake = createFakeDb();
  fake.addOwner(1, 'ant-worker');
  fake.addOwner(2, 'rival');
  fake.addAlias('worker-alias', 1);
  const keyA = fake.addKey(1);
  const keyB = fake.addKey(2);
  db.setPool(fake.pool);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  async function call(method, path, { body, token, headers = {} } = {}) {
    const res = await fetch(base + path, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  return {
    base,
    fake, call, keyA, keyB,
    close: () => new Promise((r) => server.close(r)).then(() => db.setPool(null)),
  };
}

module.exports = { startRegistrar };
