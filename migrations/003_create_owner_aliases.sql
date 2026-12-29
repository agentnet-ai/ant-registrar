-- Migration 003: Owner aliases for legacy/renamed owner slugs

CREATE TABLE IF NOT EXISTS owner_aliases (
  alias_slug VARCHAR(64)      NOT NULL PRIMARY KEY,
  owner_id   BIGINT UNSIGNED  NOT NULL,
  status     ENUM('active','retired') NOT NULL DEFAULT 'active',
  created_at DATETIME(3)      NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_owner_aliases_owner_id (owner_id),
  CONSTRAINT fk_owner_aliases_owner
    FOREIGN KEY (owner_id) REFERENCES owners (owner_id)
    ON DELETE RESTRICT ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- Seed canonical alias (idempotent)
INSERT IGNORE INTO owner_aliases (alias_slug, owner_id)
SELECT 'agentnet', owner_id FROM owners WHERE owner_slug = 'agentnet' LIMIT 1;
