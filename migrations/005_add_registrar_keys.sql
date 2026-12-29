-- Migration 005: Owner-bound registrar credentials (ANR-002)
--
-- Every registrar mutation (node issuance, lifecycle transition) must be
-- authenticated, and authentication - never request body content - establishes
-- the owner authority scope. Each credential is permanently bound to exactly
-- one owner_id. Ported from ant-resolver-public migration 011 (publisher_keys).
--
-- Only `sha256$<hex>` of the credential secret is stored; the secret is shown
-- once at issuance and cannot be recovered from this table.
--
-- FK is RESTRICT, never CASCADE: a credential is a durable security record and
-- must not disappear as a side effect of owner changes.
--
-- Idempotent (CREATE TABLE IF NOT EXISTS + information_schema guards).

SET @db := DATABASE();

CREATE TABLE IF NOT EXISTS registrar_keys (
  id           BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  key_id       VARCHAR(64)     NOT NULL,
  secret_hash  VARCHAR(255)    NOT NULL,
  owner_id     BIGINT UNSIGNED NOT NULL,
  label        VARCHAR(255)        NULL,
  status       VARCHAR(30)     NOT NULL DEFAULT 'active',
  created_at   DATETIME        DEFAULT CURRENT_TIMESTAMP,
  last_used_at DATETIME            NULL,
  revoked_at   DATETIME            NULL,
  UNIQUE KEY uq_registrar_keys_key_id (key_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

SET @idx := (SELECT COUNT(*) FROM information_schema.STATISTICS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'registrar_keys' AND INDEX_NAME = 'idx_registrar_keys_owner_status');
SET @sql := IF(@idx = 0,
  'CREATE INDEX idx_registrar_keys_owner_status ON registrar_keys (owner_id, status)',
  'SELECT ''idx_registrar_keys_owner_status exists''');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @fk := (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'registrar_keys'
    AND CONSTRAINT_NAME = 'fk_registrar_keys_owner' AND CONSTRAINT_TYPE = 'FOREIGN KEY');
SET @sql := IF(@fk = 0,
  'ALTER TABLE registrar_keys ADD CONSTRAINT fk_registrar_keys_owner FOREIGN KEY (owner_id) REFERENCES owners (owner_id) ON DELETE RESTRICT ON UPDATE RESTRICT',
  'SELECT ''fk_registrar_keys_owner exists''');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;
