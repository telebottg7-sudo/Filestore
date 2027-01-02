-- Existing rewards remain untouched. Legacy rules use policy version 1.
ALTER TABLE referrals ADD COLUMN IF NOT EXISTS reward_policy_version BIGINT NOT NULL DEFAULT 1 CHECK (reward_policy_version >= 1);
CREATE INDEX IF NOT EXISTS referrals_reward_policy_idx
  ON referrals (referrer_telegram_id, reward_policy_version) WHERE status = 'credited';
