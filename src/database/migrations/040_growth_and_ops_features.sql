-- Features 1–7: shortener analytics, failover alerts, promo codes,
-- expiring/max-use share links, banned users, scheduled broadcasts, and templates.

-- 1. Shortener click & bypass analytics
CREATE TABLE IF NOT EXISTS checkpoint_events (
  id BIGSERIAL PRIMARY KEY,
  provider_id BIGINT REFERENCES shortener_providers(id) ON DELETE SET NULL,
  owner_telegram_id BIGINT,
  user_telegram_id BIGINT,
  event_type TEXT NOT NULL CHECK (event_type IN ('started','verified','too_fast','expired','failed','skipped_failover')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS checkpoint_events_owner_created_idx
  ON checkpoint_events (owner_telegram_id, created_at DESC);
CREATE INDEX IF NOT EXISTS checkpoint_events_provider_created_idx
  ON checkpoint_events (provider_id, created_at DESC);

-- 2. Backup shortener auto-failover alert state
ALTER TABLE shortener_providers
  ADD COLUMN IF NOT EXISTS consecutive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shortener_providers
  ADD COLUMN IF NOT EXISTS last_failover_alert_at TIMESTAMPTZ;

-- 3. Promo / discount codes for premium & paid links
CREATE TABLE IF NOT EXISTS promo_codes (
  id BIGSERIAL PRIMARY KEY,
  code TEXT NOT NULL,
  owner_telegram_id BIGINT,
  applies_to TEXT NOT NULL DEFAULT 'all' CHECK (applies_to IN ('all','premium','paid_link')),
  discount_type TEXT NOT NULL CHECK (discount_type IN ('percent','fixed_inr','free_days')),
  discount_value INTEGER NOT NULL CHECK (discount_value > 0),
  max_uses INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  expires_at TIMESTAMPTZ,
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_by BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS promo_codes_owner_code_idx
  ON promo_codes (COALESCE(owner_telegram_id, 0), UPPER(code));

CREATE TABLE IF NOT EXISTS promo_redemptions (
  id BIGSERIAL PRIMARY KEY,
  promo_id BIGINT NOT NULL REFERENCES promo_codes(id) ON DELETE CASCADE,
  user_telegram_id BIGINT NOT NULL,
  target_type TEXT NOT NULL,
  target_id BIGINT,
  discount_applied_minor INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (promo_id, user_telegram_id, target_type, target_id)
);

-- 4. Expiring & max-use share links
ALTER TABLE share_links
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;
ALTER TABLE share_links
  ADD COLUMN IF NOT EXISTS max_claims INTEGER CHECK (max_claims IS NULL OR max_claims > 0);
ALTER TABLE share_links
  ADD COLUMN IF NOT EXISTS claim_count INTEGER NOT NULL DEFAULT 0 CHECK (claim_count >= 0);

-- 5. Banned / blocked users management
CREATE TABLE IF NOT EXISTS banned_users (
  id BIGSERIAL PRIMARY KEY,
  user_telegram_id BIGINT NOT NULL,
  owner_telegram_id BIGINT,
  reason TEXT,
  expires_at TIMESTAMPTZ,
  banned_by BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS banned_users_owner_user_idx
  ON banned_users (COALESCE(owner_telegram_id, 0), user_telegram_id);

-- 6. Scheduled broadcasts & reusable templates
ALTER TABLE creator_broadcasts
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS creator_broadcasts_scheduled_idx
  ON creator_broadcasts (delivery_bot_id, status, scheduled_at);

CREATE TABLE IF NOT EXISTS broadcast_templates (
  id BIGSERIAL PRIMARY KEY,
  owner_telegram_id BIGINT,
  name TEXT NOT NULL,
  message_text TEXT NOT NULL,
  button_text TEXT,
  button_url TEXT,
  created_by BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS broadcast_templates_owner_idx
  ON broadcast_templates (COALESCE(owner_telegram_id, 0), updated_at DESC);
