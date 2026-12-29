-- Migration 006: Lifecycle versions + authoritative lifecycle feed (ANR-003)
--
-- The registrar is authoritative for node lifecycle (ANS Core v2.0 §5.8,
-- §8.6-8.9). Resolvers mirror it from this feed; see
-- docs/LIFECYCLE_CONTRACT.md.
--
--   nodes.lifecycle_version   per-node version: 1 at issuance, +1 on every
--                             transition. Never decreases (trigger).
--   lifecycle_events          append-only, gapless, commit-ordered feed of
--                             every lifecycle fact. feed_seq is allocated
--                             under the lifecycle_feed_head row lock inside
--                             the mutating transaction, so a reader can never
--                             observe seq N+1 before seq N has committed.
--   lifecycle_feed_head       the single counter row (last allocated seq).
--   lifecycle_subscriptions   resolvers that receive pushed events, with
--                             persisted delivery state for retry.
--
-- Non-destructive and re-runnable:
--   * lifecycle_version is added with DEFAULT 1, so existing nodes are v1.
--   * Existing nodes are written to the feed once as SNAPSHOT events (only
--     nodes not already present), so a resolver replaying the feed from 0
--     learns the current state of every node, including ones that never
--     change again. No existing row is modified.
--   * Triggers are replaced with DROP TRIGGER IF EXISTS + CREATE TRIGGER.

SET @db := DATABASE();

-- 1. Per-node monotonic lifecycle version.
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'nodes' AND COLUMN_NAME = 'lifecycle_version');
SET @sql := IF(@c = 0,
  'ALTER TABLE nodes ADD COLUMN lifecycle_version INT UNSIGNED NOT NULL DEFAULT 1',
  'SELECT ''nodes.lifecycle_version exists''');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 2. The feed.
CREATE TABLE IF NOT EXISTS lifecycle_events (
  feed_seq          BIGINT UNSIGNED NOT NULL,
  node_id           CHAR(36)        NOT NULL,
  owner_id          BIGINT UNSIGNED NULL,
  event_type        VARCHAR(16)     NOT NULL,
  prior_state       ENUM('Active','Inactive','Retired','Revoked') NULL,
  lifecycle_state   ENUM('Active','Inactive','Retired','Revoked') NOT NULL,
  lifecycle_version INT UNSIGNED    NOT NULL,
  reason_code       VARCHAR(64)     NULL,
  changed_at        DATETIME(3)     NOT NULL,
  recorded_at       DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (feed_seq),
  UNIQUE KEY uq_lifecycle_events_node_version (node_id, lifecycle_version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS lifecycle_feed_head (
  id       TINYINT UNSIGNED NOT NULL,
  last_seq BIGINT UNSIGNED  NOT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 3. Snapshot backfill for nodes the feed has never described.
SET @base := (SELECT COALESCE(MAX(feed_seq), 0) FROM lifecycle_events);
INSERT INTO lifecycle_events
  (feed_seq, node_id, owner_id, event_type, prior_state, lifecycle_state,
   lifecycle_version, reason_code, changed_at)
SELECT @base + ROW_NUMBER() OVER (ORDER BY n.created_at, n.id),
       n.id, n.owner_id, 'SNAPSHOT', NULL, n.state, n.lifecycle_version,
       NULL, COALESCE(n.state_changed_at, n.created_at)
  FROM nodes n
 WHERE NOT EXISTS (SELECT 1 FROM lifecycle_events e WHERE e.node_id = n.id);

INSERT INTO lifecycle_feed_head (id, last_seq)
SELECT 1, COALESCE(MAX(feed_seq), 0) FROM lifecycle_events
ON DUPLICATE KEY UPDATE last_seq = GREATEST(lifecycle_feed_head.last_seq,
                                            (SELECT COALESCE(MAX(feed_seq), 0) FROM lifecycle_events));

-- 4. Subscribers (resolvers) and their delivery state. The HMAC secret is
--    never stored: secret_ref names the environment variable that holds it.
CREATE TABLE IF NOT EXISTS lifecycle_subscriptions (
  id              INT UNSIGNED    NOT NULL AUTO_INCREMENT,
  name            VARCHAR(64)     NOT NULL,
  endpoint_url    VARCHAR(512)    NOT NULL,
  secret_ref      VARCHAR(128)    NOT NULL,
  status          ENUM('active','disabled') NOT NULL DEFAULT 'active',
  delivered_seq   BIGINT UNSIGNED NOT NULL DEFAULT 0,
  attempts        INT UNSIGNED    NOT NULL DEFAULT 0,
  next_attempt_at DATETIME(3)     NULL,
  last_attempt_at DATETIME(3)     NULL,
  last_success_at DATETIME(3)     NULL,
  last_pull_at    DATETIME(3)     NULL,
  last_error      VARCHAR(255)    NULL,
  created_at      DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_lifecycle_subscriptions_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 5. Guards.
DROP TRIGGER IF EXISTS lifecycle_events_append_only_update;
CREATE TRIGGER lifecycle_events_append_only_update
  BEFORE UPDATE ON lifecycle_events FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'lifecycle_events is append-only';

DROP TRIGGER IF EXISTS lifecycle_events_append_only_delete;
CREATE TRIGGER lifecycle_events_append_only_delete
  BEFORE DELETE ON lifecycle_events FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'lifecycle_events is append-only';

DROP TRIGGER IF EXISTS nodes_identity_and_revocation_guard;
CREATE TRIGGER nodes_identity_and_revocation_guard
  BEFORE UPDATE ON nodes FOR EACH ROW
BEGIN
  IF NEW.id <> OLD.id THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'node id is immutable';
  END IF;
  IF NEW.owner_id <> OLD.owner_id THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'node owner is immutable: nodes are never reassigned';
  END IF;
  IF OLD.state = 'Revoked' AND NEW.state <> 'Revoked' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'Revoked is terminal: a revoked node cannot be reactivated';
  END IF;
  IF NEW.lifecycle_version < OLD.lifecycle_version THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'lifecycle_version is monotonic';
  END IF;
END;
