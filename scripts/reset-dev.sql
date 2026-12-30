-- reset-dev.sql — Truncate all data, preserve schema, re-seed canonical owner.
-- FK-safe ordering: children first, then parents.

SET FOREIGN_KEY_CHECKS = 0;

TRUNCATE TABLE audit_log;
-- Principal and agent registrations (migration 008).
TRUNCATE TABLE registration_keys;
TRUNCATE TABLE agent_registrations;
TRUNCATE TABLE principal_registrations;
TRUNCATE TABLE registrar_keys;
TRUNCATE TABLE nodes;
TRUNCATE TABLE owner_aliases;
TRUNCATE TABLE owners;
-- Lifecycle feed (migration 006). Subscriptions are kept but rewound; a
-- subscribed resolver must also reset its own cursor (see
-- docs/LIFECYCLE_CONTRACT.md, "Feed reset").
TRUNCATE TABLE lifecycle_events;
UPDATE lifecycle_feed_head SET last_seq = 0 WHERE id = 1;
UPDATE lifecycle_subscriptions SET delivered_seq = 0, attempts = 0, next_attempt_at = NULL, last_error = NULL;

SET FOREIGN_KEY_CHECKS = 1;

-- Re-seed canonical owner
INSERT INTO owners (owner_slug, display_name, status)
VALUES ('ant-worker', 'ANT Worker', 'active');

-- Re-seed canonical alias
INSERT INTO owner_aliases (alias_slug, owner_id)
SELECT 'ant-worker', owner_id FROM owners WHERE owner_slug = 'ant-worker' LIMIT 1;
