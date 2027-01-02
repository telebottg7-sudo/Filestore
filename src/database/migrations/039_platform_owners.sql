-- Dynamic platform co-owners managed by owners in the panel or via /owners.
-- Root owner (1572773888) and ADMIN_IDS/OWNER_ID env owners stay protected in code/env.

CREATE TABLE IF NOT EXISTS platform_owners (
  telegram_id BIGINT PRIMARY KEY,
  label TEXT,
  added_by BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
