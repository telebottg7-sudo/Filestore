ALTER TABLE delivery_bots ADD COLUMN IF NOT EXISTS start_buttons JSONB NOT NULL DEFAULT '[]'::jsonb;
