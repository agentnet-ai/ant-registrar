-- Migration 009: Principal status on the lifecycle feed; approval key revocation (ANR-006)
--
-- A principal is a SUBJECT on the existing lifecycle feed (migration 006,
-- docs/LIFECYCLE_CONTRACT.md §9): its events carry the owner principal id in
-- node_id and its own version, so ordering, push, pull, replay and gap
-- handling are exactly those of a node.
--
--   owners.principal_version        0 = never on the feed; +1 on every status
--                                   change
--   registration_keys.revoked_at    when an approval key was revoked (who, why
--                                   and the signed request are in audit_log)
--
-- owners_status_governed refuses a status change that does not advance the
-- version: a suspension nobody would be told about cannot happen by accident.
--
-- Non-destructive and re-runnable. Owners not yet on the feed are written to it
-- once with their current status.

SET @db := DATABASE();

SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'owners' AND COLUMN_NAME = 'principal_version');
SET @sql := IF(@c = 0, 'ALTER TABLE owners ADD COLUMN principal_version INT UNSIGNED NOT NULL DEFAULT 0', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @c := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'registration_keys' AND COLUMN_NAME = 'revoked_at');
SET @sql := IF(@c = 0, 'ALTER TABLE registration_keys ADD COLUMN revoked_at DATETIME(3) NULL', 'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

DROP TRIGGER IF EXISTS owners_status_governed;

SET @base := (SELECT COALESCE(MAX(feed_seq), 0) FROM lifecycle_events);
INSERT INTO lifecycle_events
  (feed_seq, node_id, owner_id, event_type, prior_state, lifecycle_state, lifecycle_version, reason_code, changed_at)
SELECT @base + ROW_NUMBER() OVER (ORDER BY o.owner_id),
       o.owner_principal_id, o.owner_id, 'PRINCIPAL_STATE', NULL,
       CASE o.status WHEN 'active' THEN 'Active' WHEN 'suspended' THEN 'Inactive' ELSE 'Retired' END,
       1, NULL, NOW(3)
  FROM owners o
 WHERE o.principal_version = 0
   AND NOT EXISTS (SELECT 1 FROM lifecycle_events e WHERE e.node_id = o.owner_principal_id);
UPDATE lifecycle_feed_head
   SET last_seq = GREATEST(last_seq, (SELECT COALESCE(MAX(feed_seq), 0) FROM lifecycle_events))
 WHERE id = 1;
UPDATE owners o SET o.principal_version = 1
 WHERE o.principal_version = 0
   AND EXISTS (SELECT 1 FROM lifecycle_events e WHERE e.node_id = o.owner_principal_id);

CREATE TRIGGER owners_status_governed
  BEFORE UPDATE ON owners FOR EACH ROW
BEGIN
  IF NEW.principal_version < OLD.principal_version THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'principal_version is monotonic';
  END IF;
  IF NEW.status <> OLD.status AND NEW.principal_version <> OLD.principal_version + 1 THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'owner status changes only through npm run principal or the API, which publish it';
  END IF;
  IF OLD.status = 'retired' AND NEW.status <> 'retired' THEN
    SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'a retired principal cannot be reactivated';
  END IF;
END;
