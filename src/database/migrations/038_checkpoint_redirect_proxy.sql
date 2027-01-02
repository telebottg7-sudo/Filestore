-- Optional redirect proxy masking for shortener verification URLs.
-- When enabled, Telegram buttons point to https://<domain>/v/<opaque_code>
-- instead of exposing the direct shortener link if a user copies the URL.

ALTER TABLE checkpoint_sessions
  ADD COLUMN IF NOT EXISTS redirect_code TEXT UNIQUE;

ALTER TABLE checkpoint_sessions
  ADD COLUMN IF NOT EXISTS short_url TEXT;

CREATE INDEX IF NOT EXISTS checkpoint_sessions_redirect_code_idx
  ON checkpoint_sessions (redirect_code)
  WHERE redirect_code IS NOT NULL;

INSERT INTO app_settings (key, value)
VALUES ('checkpoint_redirect_proxy_enabled', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;

ALTER TABLE user_creator_settings
  ADD COLUMN IF NOT EXISTS redirect_proxy_enabled BOOLEAN NOT NULL DEFAULT FALSE;
