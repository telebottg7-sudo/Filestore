import { getCreatorSettings, setCreatorForceSubEnabled } from '../wallet/repository.js';
import { cached, cacheDeletePrefix } from '../utils/cache.js';
import { normalizeForceSubMode } from '../bot/telegram-utils.js';

const CACHE_TTL = 30_000;
const cacheScope = (ownerId) => (ownerId == null ? 'main' : String(Number(ownerId)));
const invalidate = (ownerId) => cacheDeletePrefix(`force-sub:${cacheScope(ownerId)}:`);

function ownerWhere(ownerId, paramIdx) {
  if (ownerId === null || ownerId === undefined) return { clause: 'owner_telegram_id IS NULL', params: [] };
  return { clause: `owner_telegram_id = $${paramIdx}`, params: [Number(ownerId)] };
}

export async function listForceSubChannels(pool, ownerId = null) {
  return cached(`force-sub:${cacheScope(ownerId)}:channels`, CACHE_TTL, async () => {
    const scope = ownerWhere(ownerId, 1);
    const result = await pool.query(
      `SELECT id, telegram_chat_id, title, username, join_url, mode, invite_link_auto, is_enabled, last_test_status, owner_telegram_id
       FROM force_sub_channels
       WHERE ${scope.clause}
       ORDER BY id ASC
       LIMIT 15`,
      scope.params,
    );
    return result.rows.map((row) => ({
      ...row,
      mode: row.mode === 'request' ? 'request' : 'normal',
      invite_link_auto: Boolean(row.invite_link_auto),
    }));
  });
}

export async function getForceSubChannelByChatId(pool, channelId, ownerId = null) {
  const scope = ownerWhere(ownerId, 2);
  const result = await pool.query(
    `SELECT id, telegram_chat_id, title, username, join_url, mode, invite_link_auto, is_enabled, last_test_status, owner_telegram_id
     FROM force_sub_channels
     WHERE telegram_chat_id = $1 AND ${scope.clause}
     LIMIT 1`,
    [Number(channelId), ...scope.params],
  );
  if (!result.rowCount) return null;
  const row = result.rows[0];
  return {
    ...row,
    mode: row.mode === 'request' ? 'request' : 'normal',
    invite_link_auto: Boolean(row.invite_link_auto),
  };
}

export async function getForceSubGlobal(pool, ownerId = null) {
  return cached(`force-sub:${cacheScope(ownerId)}:enabled`, CACHE_TTL, async () => {
    if (ownerId !== null && ownerId !== undefined) {
      const settings = await getCreatorSettings(pool, Number(ownerId));
      return Boolean(settings.force_sub_enabled);
    }
    const setting = await pool.query("SELECT value FROM app_settings WHERE key = 'force_sub_enabled' LIMIT 1");
    return setting.rowCount ? (setting.rows[0].value === true || setting.rows[0].value === 'true') : true;
  });
}

export async function saveForceSubChannel(pool, chat, joinUrl, addedBy, ownerId = null, options = {}) {
  const normalizedOwner = ownerId == null ? null : Number(ownerId);
  const mode = normalizeForceSubMode(options.mode ?? 'normal');
  const inviteLinkAuto = options.inviteLinkAuto !== false;

  const conflictCheck = await pool.query('SELECT id, owner_telegram_id FROM force_sub_channels WHERE telegram_chat_id = $1 LIMIT 20', [chat.id]);
  const ownedByOther = conflictCheck.rows.find((row) => (row.owner_telegram_id == null ? null : Number(row.owner_telegram_id)) !== normalizedOwner);
  if (ownedByOther) throw new Error('This channel is already registered as a force-subscription channel by another user.');
  const existing = conflictCheck.rows[0];
  let saved;
  if (existing) {
    const result = await pool.query(
      `UPDATE force_sub_channels
       SET title = $2, username = $3, join_url = $4, mode = $5, invite_link_auto = $6, is_enabled = TRUE, last_test_status = 'ok', last_test_error = NULL, updated_at = NOW()
       WHERE id = $1
       RETURNING id, telegram_chat_id, title, username, join_url, mode, invite_link_auto, is_enabled, owner_telegram_id`,
      [existing.id, chat.title ?? null, chat.username ?? null, joinUrl, mode, inviteLinkAuto],
    );
    saved = result.rows[0];
  } else {
    const result = await pool.query(
      `INSERT INTO force_sub_channels (telegram_chat_id, title, username, join_url, is_enabled, last_test_status, added_by, owner_telegram_id, mode, invite_link_auto)
       VALUES ($1, $2, $3, $4, TRUE, 'ok', $5, $6, $7, $8)
       RETURNING id, telegram_chat_id, title, username, join_url, mode, invite_link_auto, is_enabled, owner_telegram_id`,
      [chat.id, chat.title ?? null, chat.username ?? null, joinUrl, addedBy, normalizedOwner, mode, inviteLinkAuto],
    );
    saved = result.rows[0];
    if (normalizedOwner !== null) {
      await setCreatorForceSubEnabled(pool, normalizedOwner, true).catch(() => {});
    }
  }
  invalidate(ownerId);
  return {
    ...saved,
    mode: saved?.mode === 'request' ? 'request' : mode,
    invite_link_auto: saved?.invite_link_auto ?? inviteLinkAuto,
  };
}

export async function updateForceSubChannelMode(pool, channelId, { mode, joinUrl, inviteLinkAuto = true }, ownerId = null) {
  const safeMode = normalizeForceSubMode(mode);
  const scope = ownerWhere(ownerId, 5);
  const result = await pool.query(
    `UPDATE force_sub_channels
     SET mode = $2, join_url = $3, invite_link_auto = $4, last_test_status = 'ok', last_test_error = NULL, updated_at = NOW()
     WHERE telegram_chat_id = $1 AND ${scope.clause}
     RETURNING id, telegram_chat_id, title, username, join_url, mode, invite_link_auto, is_enabled, owner_telegram_id`,
    [Number(channelId), safeMode, joinUrl, Boolean(inviteLinkAuto), ...scope.params],
  );
  if (!result.rowCount) return null;
  invalidate(ownerId);
  return {
    ...result.rows[0],
    mode: result.rows[0].mode === 'request' ? 'request' : 'normal',
    invite_link_auto: Boolean(result.rows[0].invite_link_auto),
  };
}

export async function setForceSubEnabled(pool, channelId, enabled, ownerId = null) {
  const scope = ownerWhere(ownerId, 3);
  const result = await pool.query(`UPDATE force_sub_channels SET is_enabled = $2, updated_at = NOW() WHERE telegram_chat_id = $1 AND ${scope.clause} RETURNING id`, [channelId, enabled, ...scope.params]);
  if (result.rowCount) invalidate(ownerId);
  return result.rowCount > 0;
}

export async function removeForceSubChannel(pool, channelId, ownerId = null) {
  const scope = ownerWhere(ownerId, 2);
  const result = await pool.query(`DELETE FROM force_sub_channels WHERE telegram_chat_id = $1 AND ${scope.clause} RETURNING id`, [channelId, ...scope.params]);
  if (result.rowCount) invalidate(ownerId);
  return result.rowCount > 0;
}

export async function setForceSubGlobal(pool, enabled, adminId, ownerId = null) {
  if (ownerId != null) await setCreatorForceSubEnabled(pool, Number(ownerId), Boolean(enabled));
  else await pool.query(`INSERT INTO app_settings (key, value, updated_by) VALUES ('force_sub_enabled', $1::jsonb, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`, [JSON.stringify(enabled), adminId]);
  invalidate(ownerId);
}

export async function recordForceSubJoinRequest(pool, { telegramChatId, userTelegramId, inviteLink = null, deliveryBotId = null }) {
  const chatId = Number(telegramChatId);
  const userId = Number(userTelegramId);
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId) || userId <= 0) return false;
  await pool.query(
    `INSERT INTO force_sub_join_requests (telegram_chat_id, user_telegram_id, invite_link, delivery_bot_id, requested_at)
     VALUES ($1, $2, $3, $4, NOW())
     ON CONFLICT (telegram_chat_id, user_telegram_id)
     DO UPDATE SET
       invite_link = EXCLUDED.invite_link,
       delivery_bot_id = COALESCE(EXCLUDED.delivery_bot_id, force_sub_join_requests.delivery_bot_id),
       requested_at = NOW()`,
    [chatId, userId, inviteLink ? String(inviteLink).slice(0, 500) : null, deliveryBotId ? Number(deliveryBotId) : null],
  );
  return true;
}

export async function hasForceSubJoinRequest(pool, telegramChatId, userTelegramId, inviteLink) {
  const chatId = Number(telegramChatId);
  const userId = Number(userTelegramId);
  if (!Number.isSafeInteger(chatId) || !Number.isSafeInteger(userId) || userId <= 0) return false;
  const result = await pool.query(
    "SELECT 1 FROM force_sub_join_requests WHERE telegram_chat_id = $1 AND user_telegram_id = $2 AND invite_link = $3 AND requested_at >= NOW() - INTERVAL '24 hours' LIMIT 1",
    [chatId, userId, inviteLink],
  );
  return result.rowCount > 0;
}
