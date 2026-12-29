-- Migration 001: Introduce canonical owner identity
-- Safe to run on an existing database with a populated nodes table.

-- 1. Create owners table
CREATE TABLE IF NOT EXISTS owners (
  owner_id    BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  owner_slug  VARCHAR(64)  NOT NULL UNIQUE,
  display_name VARCHAR(128) NULL,
  status      ENUM('active','suspended','retired') NOT NULL DEFAULT 'active',
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 2. Insert canonical owner row
INSERT IGNORE INTO owners (owner_slug, display_name, status)
VALUES ('agentnet', 'AgentNet', 'active');

-- 3. Add owner_id column to nodes (nullable initially for safe backfill)
ALTER TABLE nodes
  ADD COLUMN owner_id BIGINT UNSIGNED NULL AFTER id;

-- 4. Backfill all existing nodes to the agentnet owner
UPDATE nodes
  SET owner_id = (SELECT owner_id FROM owners WHERE owner_slug = 'agentnet')
  WHERE owner_id IS NULL;

-- 5. Enforce NOT NULL
ALTER TABLE nodes
  MODIFY COLUMN owner_id BIGINT UNSIGNED NOT NULL;

-- 6. Add FK constraint and index
ALTER TABLE nodes
  ADD INDEX idx_nodes_owner_id (owner_id),
  ADD CONSTRAINT fk_nodes_owner
    FOREIGN KEY (owner_id) REFERENCES owners (owner_id);
