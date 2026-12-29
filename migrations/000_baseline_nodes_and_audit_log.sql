-- Migration 000: Baseline nodes + audit_log tables (ANR-002)
--
-- The registrar's original `nodes` and `audit_log` tables were created outside
-- version control, so a fresh database could not be built from this repository:
-- migration 001 assumes `nodes` already exists. This baseline records the
-- PRE-001 shape exactly as it exists in deployed databases, so the existing
-- migrations replay unchanged on a fresh database:
--
--   000 (this file) -> 001 (owners + nodes.owner_id) -> 003 (owner_aliases)
--   -> 004 (governed lifecycle + append-only audit) -> 005 (registrar keys)
--
-- Idempotent and non-destructive: CREATE TABLE IF NOT EXISTS only. On an
-- existing database both tables already exist and this file changes nothing.

CREATE TABLE IF NOT EXISTS nodes (
  id               CHAR(36)     NOT NULL,
  created_at       DATETIME     NOT NULL,
  state            ENUM('Active','Inactive','Retired') NOT NULL DEFAULT 'Active',
  state_reason     VARCHAR(255) DEFAULT NULL,
  state_changed_at DATETIME     DEFAULT NULL,
  PRIMARY KEY (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS audit_log (
  id            CHAR(36)    NOT NULL,
  node_id       CHAR(36)    NOT NULL,
  event_type    VARCHAR(50) NOT NULL,
  event_payload JSON        DEFAULT NULL,
  timestamp     DATETIME    NOT NULL,
  PRIMARY KEY (id),
  KEY node_id (node_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
