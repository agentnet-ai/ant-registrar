-- Migration 008: principal and agent registrations (ANR-005)
--
-- MVRS v0.1 registration records for owners (principals) and their agents
-- (docs/REGISTRATION_CONTRACT.md). An agent is addressed by exactly one Node,
-- issued by this Registrar in the same transaction, so an agent has no
-- lifecycle of its own: its state is its Node's, governed and propagated by
-- the existing lifecycle feed (migration 006).
--
--   principal_registrations  one immutable record per owner principal
--   agent_registrations      one immutable record per agent and Node
--   registration_keys        public keys of representatives (they approve) and
--                            agents (they execute). A public key belongs to one
--                            holder only, so an agent can never approve itself.
--
-- evidence_json holds the signed request exactly as approved. Records and
-- evidence are private: no public endpoint returns them.
--
-- Non-destructive and re-runnable; no existing table changes.

CREATE TABLE IF NOT EXISTS principal_registrations (
  principal_id      CHAR(36)        NOT NULL,
  owner_id          BIGINT UNSIGNED NOT NULL,
  environment       VARCHAR(16)     NOT NULL,
  request_digest    CHAR(64)        NOT NULL,
  record_json       JSON            NOT NULL,
  record_digest     CHAR(64)        NOT NULL,
  evidence_json     JSON            NOT NULL,
  registered_by_key VARCHAR(64)     NOT NULL,
  registered_at     DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (principal_id),
  UNIQUE KEY uq_principal_registrations_owner (owner_id),
  UNIQUE KEY uq_principal_registrations_request (request_digest),
  CONSTRAINT fk_principal_registrations_owner FOREIGN KEY (owner_id)
    REFERENCES owners (owner_id) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS agent_registrations (
  agent_id          CHAR(36)        NOT NULL,
  principal_id      CHAR(36)        NOT NULL,
  node_id           CHAR(36)        NOT NULL,
  environment       VARCHAR(16)     NOT NULL,
  request_digest    CHAR(64)        NOT NULL,
  record_json       JSON            NOT NULL,
  record_digest     CHAR(64)        NOT NULL,
  evidence_json     JSON            NOT NULL,
  registered_by_key VARCHAR(64)     NOT NULL,
  registered_at     DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (agent_id),
  UNIQUE KEY uq_agent_registrations_node (node_id),
  UNIQUE KEY uq_agent_registrations_request (request_digest),
  KEY idx_agent_registrations_principal (principal_id),
  CONSTRAINT fk_agent_registrations_principal FOREIGN KEY (principal_id)
    REFERENCES principal_registrations (principal_id) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS registration_keys (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  principal_id  CHAR(36)        NOT NULL,
  holder_type   ENUM('representative','agent') NOT NULL,
  holder_id     CHAR(36)        NOT NULL,
  key_id        VARCHAR(64)     CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  public_key_x  CHAR(43)        CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  status        ENUM('active','revoked') NOT NULL DEFAULT 'active',
  created_at    DATETIME(3)     NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_registration_keys_public (public_key_x),
  UNIQUE KEY uq_registration_keys_principal_key (principal_id, key_id),
  KEY idx_registration_keys_holder (holder_type, holder_id, status),
  CONSTRAINT fk_registration_keys_principal FOREIGN KEY (principal_id)
    REFERENCES principal_registrations (principal_id) ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

DROP TRIGGER IF EXISTS principal_registrations_immutable;
CREATE TRIGGER principal_registrations_immutable
  BEFORE UPDATE ON principal_registrations FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'principal_registrations is immutable';
DROP TRIGGER IF EXISTS principal_registrations_no_delete;
CREATE TRIGGER principal_registrations_no_delete
  BEFORE DELETE ON principal_registrations FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'principal_registrations is immutable';

DROP TRIGGER IF EXISTS agent_registrations_immutable;
CREATE TRIGGER agent_registrations_immutable
  BEFORE UPDATE ON agent_registrations FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'agent_registrations is immutable';
DROP TRIGGER IF EXISTS agent_registrations_no_delete;
CREATE TRIGGER agent_registrations_no_delete
  BEFORE DELETE ON agent_registrations FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'agent_registrations is immutable';

DROP TRIGGER IF EXISTS registration_keys_guard;
CREATE TRIGGER registration_keys_guard
  BEFORE UPDATE ON registration_keys FOR EACH ROW
BEGIN
  IF NEW.id <> OLD.id OR NEW.principal_id <> OLD.principal_id OR NEW.holder_type <> OLD.holder_type
     OR NEW.holder_id <> OLD.holder_id OR NEW.key_id <> OLD.key_id OR NEW.public_key_x <> OLD.public_key_x THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registration key binding is immutable';
  END IF;
  IF OLD.status = 'revoked' AND NEW.status <> 'revoked' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a revoked registration key cannot be reactivated';
  END IF;
END;
DROP TRIGGER IF EXISTS registration_keys_no_delete;
CREATE TRIGGER registration_keys_no_delete
  BEFORE DELETE ON registration_keys FOR EACH ROW
  SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'registration_keys rows are never deleted';
