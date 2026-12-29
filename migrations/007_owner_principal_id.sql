-- Migration 007: canonical owner principal identifier (ANR-003 reconciliation)
--
-- Every owner gets a stable, opaque, Registrar-issued principal identifier
-- (`owner_principal_id`, random UUID v4). It is the canonical owner identity
-- across AgentNet (docs/OWNER_IDENTITY_DECISION.md). The numeric owner_id is
-- kept unchanged as an internal key; every foreign key and owner relationship
-- stays as it is.
--
-- Non-destructive and re-runnable:
--   * The column is added only if missing; existing rows are backfilled once
--     (rows that already have a value are never touched).
--   * New owners get a value from a BEFORE INSERT trigger, so existing INSERT
--     statements (seeds, scripts, tests) keep working unchanged.
--   * Once assigned, the value can never change or be cleared (trigger).
--   * Values come from RANDOM_BYTES, so they reveal no time, host or sequence.

SET @db := DATABASE();

-- 1. Column (nullable while backfilling).
SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'owners' AND COLUMN_NAME = 'owner_principal_id');
SET @sql := IF(@c = 0,
  'ALTER TABLE owners ADD COLUMN owner_principal_id CHAR(36) NULL AFTER owner_id',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 2. Backfill: random RFC 4122 version-4 UUIDs, lower case.
UPDATE owners
   SET owner_principal_id = LOWER(CONCAT(
         HEX(RANDOM_BYTES(4)), '-',
         HEX(RANDOM_BYTES(2)), '-',
         '4', SUBSTR(HEX(RANDOM_BYTES(2)), 2), '-',
         HEX(8 | (ORD(RANDOM_BYTES(1)) & 3)), SUBSTR(HEX(RANDOM_BYTES(2)), 2), '-',
         HEX(RANDOM_BYTES(6))))
 WHERE owner_principal_id IS NULL;

-- 3. Required and unique.
ALTER TABLE owners MODIFY COLUMN owner_principal_id CHAR(36) NOT NULL;
SET @c := (SELECT COUNT(*) FROM information_schema.STATISTICS
            WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'owners' AND INDEX_NAME = 'uq_owners_principal_id');
SET @sql := IF(@c = 0,
  'ALTER TABLE owners ADD UNIQUE KEY uq_owners_principal_id (owner_principal_id)',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 4. Issued by the Registrar on insert; never caller-chosen when absent.
DROP TRIGGER IF EXISTS owners_principal_id_issue;
CREATE TRIGGER owners_principal_id_issue
BEFORE INSERT ON owners
FOR EACH ROW
SET NEW.owner_principal_id = COALESCE(NEW.owner_principal_id, LOWER(CONCAT(
      HEX(RANDOM_BYTES(4)), '-',
      HEX(RANDOM_BYTES(2)), '-',
      '4', SUBSTR(HEX(RANDOM_BYTES(2)), 2), '-',
      HEX(8 | (ORD(RANDOM_BYTES(1)) & 3)), SUBSTR(HEX(RANDOM_BYTES(2)), 2), '-',
      HEX(RANDOM_BYTES(6)))));

-- 5. Stable: never changed once issued.
DROP TRIGGER IF EXISTS owners_principal_id_immutable;
CREATE TRIGGER owners_principal_id_immutable
BEFORE UPDATE ON owners
FOR EACH ROW
BEGIN
  IF NOT (NEW.owner_principal_id <=> OLD.owner_principal_id) THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'owner_principal_id is immutable';
  END IF;
END;
