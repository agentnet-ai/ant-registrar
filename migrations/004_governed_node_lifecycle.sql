-- Migration 004: Governed node lifecycle + append-only audit (ANR-002)
--
-- ANS Core v2.0 §5.8 / §8.6-8.7 / §8.9:
--   * Nodes have exactly one of Active, Inactive, Retired, Revoked.
--   * Revocation records timestamp, reason code and authority reference.
--   * Audit logs are immutable; Nodes are never deleted or reassigned.
--
-- Non-destructive and re-runnable:
--   * The state ENUM is only WIDENED (value appended); existing rows keep
--     their values.
--   * New audit_log columns are NULLable; legacy rows written before this
--     migration keep their original event_payload and simply have
--     NULL structured fields.
--   * Column/index additions are guarded with information_schema checks
--     (same pattern as ant-resolver-public migrations 004-011).
--   * Triggers are replaced with DROP TRIGGER IF EXISTS + CREATE TRIGGER,
--     which touches no data.
--
-- TRUNCATE does not fire triggers, so the dev-only scripts/reset-dev.sql
-- continues to work; it is blocked in production by scripts/reset-dev.js.

SET @db := DATABASE();

-- 1. Lifecycle: add the Revoked state.
ALTER TABLE nodes
  MODIFY COLUMN state ENUM('Active','Inactive','Retired','Revoked') NOT NULL DEFAULT 'Active';

-- 2. Structured, queryable audit fields.
--    seq           deterministic append order (timestamp has 1s precision)
--    owner_id      owner authority scope the event was performed under
--    actor_type    kind of authority (registrar_key)
--    actor_ref     non-secret authority reference (registrar key_id)
--    prior_state / new_state   lifecycle transition
--    reason_code / reason      required reason code + optional free text

SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'audit_log' AND COLUMN_NAME = 'seq');
SET @sql := IF(@c = 0,
  'ALTER TABLE audit_log ADD COLUMN seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT UNIQUE',
  'SELECT ''audit_log.seq exists''');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'audit_log' AND COLUMN_NAME = 'owner_id');
SET @sql := IF(@c = 0,
  'ALTER TABLE audit_log
     ADD COLUMN owner_id    BIGINT UNSIGNED NULL,
     ADD COLUMN actor_type  VARCHAR(32)     NULL,
     ADD COLUMN actor_ref   VARCHAR(64)     NULL,
     ADD COLUMN prior_state VARCHAR(16)     NULL,
     ADD COLUMN new_state   VARCHAR(16)     NULL,
     ADD COLUMN reason_code VARCHAR(64)     NULL,
     ADD COLUMN reason      VARCHAR(255)    NULL',
  'SELECT ''audit_log structured columns exist''');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'audit_log' AND INDEX_NAME = 'idx_audit_log_node_seq');
SET @sql := IF(@idx = 0,
  'CREATE INDEX idx_audit_log_node_seq ON audit_log (node_id, seq)',
  'SELECT ''idx_audit_log_node_seq exists''');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 3. Append-only audit log: rows can be inserted, never changed or removed.
DROP TRIGGER IF EXISTS audit_log_append_only_update;
CREATE TRIGGER audit_log_append_only_update
  BEFORE UPDATE ON audit_log FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit_log is append-only: UPDATE is not permitted';

DROP TRIGGER IF EXISTS audit_log_append_only_delete;
CREATE TRIGGER audit_log_append_only_delete
  BEFORE DELETE ON audit_log FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'audit_log is append-only: DELETE is not permitted';

-- 4. Nodes are never deleted (lifecycle state expresses status instead).
DROP TRIGGER IF EXISTS nodes_no_delete;
CREATE TRIGGER nodes_no_delete
  BEFORE DELETE ON nodes FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'nodes are never deleted; change lifecycle state instead';

-- 5. Identity is immutable and Revoked is terminal, even for direct SQL.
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
END;
