ALTER TABLE force_sub_channels ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE force_sub_channels ADD COLUMN IF NOT EXISTS invite_link_auto BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE force_sub_channels DROP CONSTRAINT IF EXISTS force_sub_channels_mode_check;
ALTER TABLE force_sub_channels ADD CONSTRAINT force_sub_channels_mode_check CHECK (mode IN ('normal', 'request'));

CREATE TABLE IF NOT EXISTS force_sub_join_requests (
  id BIGSERIAL PRIMARY KEY,
  telegram_chat_id BIGINT NOT NULL,
  user_telegram_id BIGINT NOT NULL,
  invite_link TEXT,
  delivery_bot_id BIGINT NULL REFERENCES delivery_bots(id) ON DELETE SET NULL,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (telegram_chat_id, user_telegram_id)
);

CREATE INDEX IF NOT EXISTS idx_force_sub_join_requests_lookup
  ON force_sub_join_requests (telegram_chat_id, user_telegram_id);
