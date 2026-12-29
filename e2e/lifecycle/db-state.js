// node e2e/lifecycle/db-state.js <registrar_db> <resolver_db>
// Read-only schema/count/checksum summary, used before and after migrating.
const R = require('path').resolve(__dirname, '..', '..');
require(`${R}/node_modules/dotenv`).config({ path: `${R}/.env`, quiet: true });
const m = require(`${R}/node_modules/mysql2/promise`);
const [reg, res] = process.argv.slice(2);
(async () => {
  const c = await m.createConnection({ host: '127.0.0.1', port: 3306, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
  const one = async (s, p) => (await c.query(s, p))[0][0];
  const names = async (s, p) => (await c.query(s, p))[0].map((r) => Object.values(r)[0]).join(',');
  const out = {};
  out.registrar = {
    tables: await names('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? ORDER BY 1', [reg]),
    triggers: await names('SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=? ORDER BY 1', [reg]),
    counts: await one(`SELECT (SELECT COUNT(*) FROM \`${reg}\`.nodes) nodes, (SELECT COUNT(*) FROM \`${reg}\`.owners) owners, (SELECT COUNT(*) FROM \`${reg}\`.owner_aliases) aliases, (SELECT COUNT(*) FROM \`${reg}\`.audit_log) audit`),
  };
  const hasFeed = (await one('SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?', [reg, 'lifecycle_events'])).n > 0;
  if (hasFeed) out.registrar.feed = await one(`SELECT (SELECT COUNT(*) FROM \`${reg}\`.lifecycle_events) events, (SELECT COUNT(DISTINCT node_id) FROM \`${reg}\`.lifecycle_events) nodes_in_feed, (SELECT MIN(feed_seq) FROM \`${reg}\`.lifecycle_events) min_seq, (SELECT MAX(feed_seq) FROM \`${reg}\`.lifecycle_events) max_seq, (SELECT last_seq FROM \`${reg}\`.lifecycle_feed_head WHERE id=1) head, (SELECT COUNT(*) FROM \`${reg}\`.lifecycle_events e JOIN \`${reg}\`.nodes n ON n.id=e.node_id WHERE e.lifecycle_state<>n.state OR e.lifecycle_version<>n.lifecycle_version) mismatched, (SELECT GROUP_CONCAT(DISTINCT event_type) FROM \`${reg}\`.lifecycle_events) types, (SELECT COUNT(*) FROM \`${reg}\`.lifecycle_subscriptions) subscriptions`);
  const hasLc = (await one('SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? AND COLUMN_NAME=?', [reg, 'nodes', 'lifecycle_state'])).n > 0;
  out.registrar.state_col = hasLc ? await names(`SELECT CONCAT(lifecycle_state,':',COUNT(*)) FROM \`${reg}\`.nodes GROUP BY lifecycle_state`) : await names(`SELECT CONCAT(state,':',COUNT(*)) FROM \`${reg}\`.nodes GROUP BY state`);
  out.registrar.node_checksum = (await one(`SELECT BIT_XOR(CRC32(CONCAT_WS('|',id,owner_id,created_at))) x FROM \`${reg}\`.nodes`)).x;
  out.resolver = {
    tables: await names('SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=? ORDER BY 1', [res]),
    triggers: await names('SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=? ORDER BY 1', [res]),
    counts: await one(`SELECT (SELECT COUNT(*) FROM \`${res}\`.nodes) nodes, (SELECT COUNT(*) FROM \`${res}\`.capsules) capsules, (SELECT COUNT(*) FROM \`${res}\`.owners) owners, (SELECT COUNT(*) FROM \`${res}\`.resolution_events) events, (SELECT COUNT(*) FROM \`${res}\`.publisher_keys) publisher_keys`),
    node_checksum: (await one(`SELECT BIT_XOR(CRC32(CONCAT_WS('|',id,owner_id,node_uri))) x FROM \`${res}\`.nodes`)).x,
    capsule_checksum: (await one(`SELECT BIT_XOR(CRC32(CONCAT_WS('|',id,capsule_uri,node_id,status,MD5(capsule_json)))) x FROM \`${res}\`.capsules`)).x,
  };
  const hasMirror = (await one('SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?', [res, 'registrar_lifecycle_sync'])).n > 0;
  if (hasMirror) out.resolver.mirror = await one(`SELECT (SELECT COUNT(*) FROM \`${res}\`.registrar_node_lifecycle) mirror_rows, (SELECT applied_seq FROM \`${res}\`.registrar_lifecycle_sync WHERE id=1) applied_seq, (SELECT COUNT(*) FROM \`${res}\`.registrar_lifecycle_sync) sync_rows`);
  console.log(JSON.stringify(out, null, 1));
  await c.end();
})().catch((e) => { console.error('VERIFY ERROR', e.message); process.exit(1); });
