-- Migration 010: Registrar-governed execution ledger assignment (ANR-007)
--
-- Which execution ledger may consume an agent's Execution Capsules is decided
-- here, not by the agent (docs/LEDGER_GOVERNANCE.md).
--
--   execution_ledgers          ledgers an operator has registered. At most one is
--                              the default, assigned when an agent registers.
--   agent_ledger_assignments   append-only history. The current assignment is the
--                              highest version. ledger_id NULL means CLOSED: no
--                              ledger may consume anything for the agent.
--   lifecycle_events.ledger_id carries the assignment on the existing feed: the
--                              subject (node_id) is the AGENT id, with versions of
--                              its own, as for a principal (migration 009).
--
-- An agent moves in two steps, never directly: close (no ledger valid), then
-- assign with the digest of the handover of what was already consumed. So two
-- ledgers are never valid for one agent at the same time.
--
-- Non-destructive and re-runnable. Existing agents are assigned nothing: until an
-- operator assigns them they cannot execute.

SET @db := DATABASE();
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'lifecycle_events' AND COLUMN_NAME = 'ledger_id');
SET @sql := IF(@c = 0, 'ALTER TABLE lifecycle_events ADD COLUMN ledger_id CHAR(36) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

CREATE TABLE IF NOT EXISTS execution_ledgers (
  ledger_id     CHAR(36)     CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  label         VARCHAR(128) NOT NULL,
  status        ENUM('active','retired') NOT NULL DEFAULT 'active',
  is_default    TINYINT UNSIGNED NULL, -- 1 or NULL, so that at most one row can be the default
  registered_by VARCHAR(64)  NOT NULL,
  created_at    DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (ledger_id),
  UNIQUE KEY uq_execution_ledgers_default (is_default),
  CONSTRAINT ck_execution_ledgers_default CHECK (is_default IS NULL OR (is_default = 1 AND status = 'active'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS agent_ledger_assignments (
  agent_id        CHAR(36)     NOT NULL,
  version         INT UNSIGNED NOT NULL,
  ledger_id       CHAR(36)     CHARACTER SET ascii COLLATE ascii_bin NULL,
  handover_digest CHAR(64)     CHARACTER SET ascii COLLATE ascii_bin NULL,
  reason_code     VARCHAR(64)  NOT NULL,
  actor_type      VARCHAR(32)  NOT NULL,
  actor_ref       VARCHAR(64)  NOT NULL,
  assigned_at     DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (agent_id, version),
  KEY idx_agent_ledger_assignments_ledger (ledger_id),
  CONSTRAINT fk_agent_ledger_assignments_agent FOREIGN KEY (agent_id)
    REFERENCES agent_registrations (agent_id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT fk_agent_ledger_assignments_ledger FOREIGN KEY (ledger_id)
    REFERENCES execution_ledgers (ledger_id) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

DROP TRIGGER IF EXISTS execution_ledgers_guard;
CREATE TRIGGER execution_ledgers_guard
  BEFORE UPDATE ON execution_ledgers FOR EACH ROW
BEGIN
  IF NEW.ledger_id <> OLD.ledger_id THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'an execution ledger id is immutable';
  END IF;
  IF OLD.status = 'retired' AND NEW.status <> 'retired' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a retired execution ledger cannot be reactivated';
  END IF;
END;
DROP TRIGGER IF EXISTS execution_ledgers_no_delete;
CREATE TRIGGER execution_ledgers_no_delete
  BEFORE DELETE ON execution_ledgers FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'execution ledgers are never deleted';
END;

DROP TRIGGER IF EXISTS agent_ledger_assignments_guard;
CREATE TRIGGER agent_ledger_assignments_guard
  BEFORE INSERT ON agent_ledger_assignments FOR EACH ROW
BEGIN
  DECLARE last_version INT UNSIGNED DEFAULT 0;
  DECLARE last_ledger CHAR(36) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL;
  SELECT COALESCE(MAX(version), 0) INTO last_version FROM agent_ledger_assignments WHERE agent_id = NEW.agent_id;
  IF NEW.version <> last_version + 1 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'ledger assignment versions are consecutive';
  END IF;
  IF last_version > 0 THEN
    SELECT ledger_id INTO last_ledger FROM agent_ledger_assignments WHERE agent_id = NEW.agent_id AND version = last_version;
  END IF;
  IF (NEW.ledger_id IS NULL) = (last_ledger IS NULL) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'an agent moves between ledgers only through a closed assignment';
  END IF;
  IF NEW.ledger_id IS NOT NULL AND last_version > 0 AND NEW.handover_digest IS NULL THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a reassignment needs the digest of its handover';
  END IF;
  IF NEW.ledger_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM execution_ledgers WHERE ledger_id = NEW.ledger_id AND status = 'active') THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'the execution ledger is not active';
  END IF;
END;
DROP TRIGGER IF EXISTS agent_ledger_assignments_no_update;
CREATE TRIGGER agent_ledger_assignments_no_update
  BEFORE UPDATE ON agent_ledger_assignments FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'agent_ledger_assignments is append-only';
END;
DROP TRIGGER IF EXISTS agent_ledger_assignments_no_delete;
CREATE TRIGGER agent_ledger_assignments_no_delete
  BEFORE DELETE ON agent_ledger_assignments FOR EACH ROW
BEGIN
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'agent_ledger_assignments is append-only';
END;
