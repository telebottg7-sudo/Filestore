// Telegram deleteMessage permits deletion for less than 48 hours.
// Leave an hour for polling, outages and retry backoff.
export const MAX_CREATOR_AUTO_DELETE_MINUTES = 2820;

function validGlobalMinutes(raw) {
  const minutes = Number(raw ?? 0);
  return Number.isInteger(minutes) && minutes >= 0 && minutes <= 10080 ? minutes : 0;
}

export function validateCreatorAutoDeleteMinutes(minutes) {
  if (minutes === null) return null; // inherit global policy
  if (!Number.isSafeInteger(minutes) || minutes < 0 || minutes > MAX_CREATOR_AUTO_DELETE_MINUTES) {
    throw Object.assign(new Error('Timer must be null (inherit) or an integer from 0 to 2820 minutes.'), { statusCode: 400 });
  }
  return minutes;
}

export async function getAutoDeleteMinutes(pool, deliveryBotId = null) {
  const result = deliveryBotId === null
    ? await pool.query("SELECT setting_value FROM delivery_settings WHERE setting_key = 'auto_delete_minutes'")
    : await pool.query(
        `SELECT COALESCE(
          (SELECT auto_delete_minutes::text FROM delivery_bots WHERE id = $1 AND owner_telegram_id IS NOT NULL),
          (SELECT setting_value FROM delivery_settings WHERE setting_key = 'auto_delete_minutes')
        ) AS setting_value`, [deliveryBotId],
      );
  return validGlobalMinutes(result.rows[0]?.setting_value);
}

function creatorScope(botId, ownerId) {
  if (!Number.isSafeInteger(Number(botId)) || Number(botId) <= 0 ||
      !Number.isSafeInteger(Number(ownerId)) || Number(ownerId) <= 0) {
    throw Object.assign(new Error('Invalid creator or delivery bot.'), { statusCode: 400 });
  }
  return [Number(botId), Number(ownerId)];
}

function serializeBotTimer(row) {
  if (!row) return null;
  const override = row.auto_delete_minutes == null ? null : Number(row.auto_delete_minutes);
  const globalMinutes = validGlobalMinutes(row.global_minutes);
  return { botId: Number(row.id), username: row.username, minutes: override,
    globalMinutes, effectiveMinutes: override ?? globalMinutes, inherited: override === null };
}

export async function getCreatorBotAutoDeleteConfig(pool, botId, ownerId) {
  const params = creatorScope(botId, ownerId);
  const result = await pool.query(
    `SELECT id, username, auto_delete_minutes,
      (SELECT setting_value FROM delivery_settings WHERE setting_key = 'auto_delete_minutes') AS global_minutes
     FROM delivery_bots WHERE id = $1 AND owner_telegram_id = $2`, params,
  );
  return serializeBotTimer(result.rows[0]);
}

export async function setCreatorBotAutoDeleteMinutes(pool, botId, ownerId, minutes) {
  const params = creatorScope(botId, ownerId);
  const result = await pool.query(
    `UPDATE delivery_bots SET auto_delete_minutes = $3, updated_at = NOW()
     WHERE id = $1 AND owner_telegram_id = $2
     RETURNING id, username, auto_delete_minutes,
       (SELECT setting_value FROM delivery_settings WHERE setting_key = 'auto_delete_minutes') AS global_minutes`,
    [...params, validateCreatorAutoDeleteMinutes(minutes)],
  );
  return serializeBotTimer(result.rows[0]);
}

export async function setAutoDeleteMinutes(pool, minutes, adminId) {
  await pool.query(
    "INSERT INTO delivery_settings (setting_key, setting_value, updated_by) VALUES ('auto_delete_minutes', $1, $2) ON CONFLICT (setting_key) DO UPDATE SET setting_value = EXCLUDED.setting_value, updated_by = EXCLUDED.updated_by, updated_at = NOW()",
    [String(minutes), adminId],
  );
}

export async function claimDueDeletion(pool, identity, leaseOwner) {
  const result = await pool.query(
    `UPDATE scheduled_message_deletions
     SET status = 'processing', locked_until = NOW() + INTERVAL '60 seconds', retry_after = NULL,
         locked_by = $2, attempt_count = attempt_count + 1, updated_at = NOW()
     WHERE id = (
       SELECT id FROM scheduled_message_deletions
       WHERE delivery_bot_identity = $1 AND delete_at <= NOW() AND (retry_after IS NULL OR retry_after <= NOW())
         AND (status = 'pending' OR (status = 'processing' AND locked_until < NOW()))
       ORDER BY delete_at ASC LIMIT 1 FOR UPDATE SKIP LOCKED
     )
     RETURNING id, chat_id, message_id`,
    [identity, leaseOwner],
  );
  const row = result.rows[0];
  return row ? { id: row.id, chatId: row.chat_id, messageId: row.message_id, leaseOwner } : null;
}

export async function finishScheduledDeletion(pool, id, leaseOwner) {
  const result = await pool.query(
    "UPDATE scheduled_message_deletions SET status = 'deleted', locked_until = NULL, locked_by = NULL, last_error = NULL, updated_at = NOW() WHERE id = $1 AND status = 'processing' AND locked_by = $2 AND locked_until > NOW()",
    [id, leaseOwner],
);
  return result.rowCount === 1;
}

export async function failScheduledDeletion(pool, id, leaseOwner, error) {
  const result = await pool.query(
    `UPDATE scheduled_message_deletions SET status = CASE WHEN attempt_count >= 5 THEN 'failed' ELSE 'pending' END,
     retry_after = CASE WHEN attempt_count >= 5 THEN NULL ELSE NOW() + make_interval(secs => LEAST(3600, (30 * POWER(2, GREATEST(attempt_count - 1, 0)))::int)) END,
     locked_until = NULL, locked_by = NULL, last_error = $3, updated_at = NOW()
     WHERE id = $1 AND status = 'processing' AND locked_by = $2 AND locked_until > NOW()`,
    [id, leaseOwner, String(error).slice(0, 500)],
  );
  return result.rowCount === 1;
}
export async function listFailedScheduledDeletions(pool, limit = 15) {
  const safeLimit = Math.max(1, Math.min(25, Number.isInteger(limit) ? limit : 15));
  const result = await pool.query(
    `SELECT id, delivery_bot_identity, chat_id, message_id, delete_at, attempt_count, last_error, updated_at
     FROM scheduled_message_deletions WHERE status = 'failed'
     ORDER BY updated_at DESC, id DESC LIMIT $1`,
    [safeLimit],
  );
  return result.rows;
}

export async function getNextScheduledDeletionDelay(pool, identity, maxDelayMs = 60_000) {
  const result = await pool.query(
    `SELECT MIN(GREATEST(delete_at, COALESCE(retry_after, delete_at), CASE WHEN status = 'processing' THEN COALESCE(locked_until, delete_at) ELSE delete_at END)) AS next_at
     FROM scheduled_message_deletions
     WHERE delivery_bot_identity = $1 AND status IN ('pending', 'processing')`,
    [identity],
  );
  const nextAt = result.rows[0]?.next_at;
  if (!nextAt) return maxDelayMs;
  const delta = new Date(nextAt).getTime() - Date.now();
  return Math.max(250, Math.min(maxDelayMs, Number.isFinite(delta) ? delta : maxDelayMs));
}
