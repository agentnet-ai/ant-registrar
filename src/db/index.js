const mysql = require('mysql2/promise');

// The pool is created lazily so the app can be loaded (e.g. by tests) without
// a database, and so tests can substitute an in-memory pool via setPool().
let pool = null;

const getPool = () => {
  if (!pool) {
    pool = mysql.createPool({
      host: process.env.DB_HOST,
      user: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_NAME,
      port: process.env.DB_PORT || 3306,
      waitForConnections: true,
      connectionLimit: 10,
    });
  }
  return pool;
};

const setPool = (replacement) => {
  pool = replacement;
};

// Convenience bound executor for single-statement reads.
const execute = (sql, params) => getPool().execute(sql, params);

module.exports = { getPool, setPool, execute };
