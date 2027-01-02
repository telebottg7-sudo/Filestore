import { escapeHtml } from './telegram-utils.js';
import { formatMoney } from '../utils/validation.js';

export const LOG_CHANNEL_SETTING_KEY = 'bot_log_channel';
const CACHE_TTL_MS = 30_000;
const TELEGRAM_MAX_TEXT = 4000;
const CHANNEL_ID_PATTERN = /^-100\d+$/;

const cache = new WeakMap();

function getCacheEntry(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const entry = cache.get(pool);
  if (!entry || entry.expiresAt <= Date.now()) return null;
  return entry.value;
}

function setCacheEntry(pool, value) {
  if (!pool || typeof pool !== 'object') return;
  cache.set(pool, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

export function clearLogChannelCache(pool) {
  if (!pool || typeof pool !== 'object') return;
  cache.delete(pool);
}

export function readLogChannelInput(message) {
  const forwarded = message?.forward_origin;
  const chat = forwarded?.type === 'channel' ? forwarded.chat : message?.forward_from_chat;
  const value = chat?.type === 'channel' ? String(chat.id) : String(message?.text ?? '').trim();
  return CHANNEL_ID_PATTERN.test(value) ? value : null;
}

export async function validateLogChannel(telegram, chatId, ownerId) {
  const id = String(chatId ?? '').trim();
  if (!CHANNEL_ID_PATTERN.test(id)) {
    throw new Error('Send a private channel ID beginning with -100, or forward a channel post.');
  }
  try {
    const chat = await telegram.getChat(id);
    if (chat.type !== 'channel' || chat.username || chat.active_usernames?.length) {
      throw new Error('PRIVATE');
    }
    const me = await telegram.getMe();
    const member = await telegram.getChatMember(id, me.id);
    if (member.status !== 'creator' && !(member.status === 'administrator' && member.can_post_messages === true)) {
      throw new Error('POST');
    }
    if (ownerId != null) {
      const owner = await telegram.getChatMember(id, ownerId);
      if (!['creator', 'administrator'].includes(owner.status)) {
        throw new Error('OWNER');
      }
    }
    return {
      chatId: id,
      title: String(chat.title ?? 'Private Log Channel').slice(0, 120),
    };
  } catch (error) {
    if (error.message === 'PRIVATE') throw new Error('Choose a private Telegram channel, not a public channel or group.');
    if (error.message === 'POST') throw new Error('Add the main bot as channel administrator with permission to post messages.');
    if (error.message === 'OWNER') throw new Error('You must be an administrator of the log channel.');
    throw new Error('Could not access the channel. Check its ID and the main bot’s administrator permissions.');
  }
}

export async function getLogChannelSettings(pool, { bypassCache = false } = {}) {
  if (!pool || pool.isMock || typeof pool.query !== 'function') return null;
  if (!bypassCache) {
    const cached = getCacheEntry(pool);
    if (cached !== null) return cached;
  }
  try {
    const { rows } = await pool.query('SELECT value FROM app_settings WHERE key = $1 LIMIT 1', [LOG_CHANNEL_SETTING_KEY]);
    if (!rows.length) {
      setCacheEntry(pool, { chatId: null, enabled: false, title: null });
      return { chatId: null, enabled: false, title: null };
    }
    const val = rows[0].value ?? {};
    const chatId = typeof val.chatId === 'string' && CHANNEL_ID_PATTERN.test(val.chatId) ? val.chatId : null;
    const settings = {
      chatId,
      enabled: Boolean(chatId && val.enabled !== false),
      title: typeof val.title === 'string' && val.title.trim() ? val.title.trim().slice(0, 120) : null,
    };
    setCacheEntry(pool, settings);
    return settings;
  } catch {
    return null;
  }
}

export async function saveLogChannelSettings(pool, { chatId, title = null, enabled = true }, ownerId = null) {
  const id = String(chatId ?? '').trim();
  if (!CHANNEL_ID_PATTERN.test(id)) {
    throw new Error('Invalid private log channel ID.');
  }
  const cleanTitle = title ? String(title).trim().slice(0, 120) : null;
  const payload = { chatId: id, enabled: Boolean(enabled), title: cleanTitle };
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_by)
     VALUES ($1, $2::jsonb, $3)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [LOG_CHANNEL_SETTING_KEY, JSON.stringify(payload), ownerId ?? null],
  );
  setCacheEntry(pool, payload);
  return payload;
}

export async function setLogChannelEnabled(pool, enabled, ownerId = null) {
  const current = await getLogChannelSettings(pool, { bypassCache: true });
  if (!current?.chatId) {
    throw new Error('Set a private log channel first.');
  }
  return saveLogChannelSettings(pool, { chatId: current.chatId, title: current.title, enabled: Boolean(enabled) }, ownerId);
}

export async function clearLogChannelSettings(pool) {
  await pool.query('DELETE FROM app_settings WHERE key = $1', [LOG_CHANNEL_SETTING_KEY]);
  clearLogChannelCache(pool);
  return { chatId: null, enabled: false, title: null };
}

function fmtAmount(amountMinor, currency) {
  if (amountMinor === null || amountMinor === undefined) return '—';
  const curr = String(currency || 'INR').toUpperCase();
  if (curr === 'XTR') return `${Number(amountMinor)} ⭐`;
  return formatMoney(Number(amountMinor), curr);
}

function fmtUser(userOrId, username = null, firstName = null) {
  const id = typeof userOrId === 'object' && userOrId !== null ? userOrId.id : userOrId;
  const uName = typeof userOrId === 'object' && userOrId !== null ? userOrId.username : username;
  const fName = typeof userOrId === 'object' && userOrId !== null ? userOrId.first_name : firstName;
  const parts = [];
  if (fName) parts.push(escapeHtml(String(fName).slice(0, 64)));
  if (uName) parts.push(`@${escapeHtml(String(uName).replace(/^@/, '').slice(0, 48))}`);
  const idText = id !== null && id !== undefined ? `<code>${escapeHtml(String(id))}</code>` : '';
  return parts.length ? `${parts.join(' · ')} (${idText})` : idText || 'Unknown';
}

function sanitizeLineText(value, max = 160) {
  return escapeHtml(
    String(value ?? '')
      .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, '[REDACTED_URL]')
      .replace(/\b\d{6,16}:[A-Za-z0-9_-]{20,}\b/g, '[REDACTED_TOKEN]')
      .slice(0, max),
  );
}

function fmtMethod(method) {
  const m = String(method || '').toLowerCase();
  if (m === 'telegram_stars') return 'Telegram Stars ⭐';
  if (m === 'fampay') return 'FamPay UPI';
  return m ? escapeHtml(m) : 'Unknown';
}

export function formatBotLogMessage(event = {}) {
  const time = new Date(event.timestamp || Date.now()).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  let header = '📌 <b>Bot Activity Log</b>';
  let lines = [];

  switch (event.type) {
    case 'user_joined': {
      header = '👤 <b>New User Joined</b>';
      const source = event.source === 'delivery_bot'
        ? `Delivery Bot${event.botUsername ? ` (@${sanitizeLineText(String(event.botUsername).replace(/^@/, ''), 48)})` : ''}`
        : 'Main Bot';
      lines = [
        `<b>User:</b> ${fmtUser(event.user ?? event.userId, event.username, event.firstName)}`,
        `<b>Bot:</b> ${source}`,
      ];
      break;
    }
    case 'premium_purchased': {
      header = event.isCreatorPlan ? '💎 <b>Creator Premium Purchased</b>' : '💎 <b>Premium Purchased</b>';
      lines = [
        `<b>Buyer:</b> ${fmtUser(event.userId, event.username, event.firstName)}`,
        ...(event.planName ? [`<b>Plan:</b> ${sanitizeLineText(event.planName, 80)}${event.days ? ` (${Number(event.days)}d)` : ''}`] : []),
        `<b>Amount:</b> <code>${escapeHtml(fmtAmount(event.amountMinor, event.currency))}</code>`,
        `<b>Method:</b> ${fmtMethod(event.method)}`,
        ...(event.creatorCredit ? [
          `<b>Creator Credited:</b> <code>${escapeHtml(fmtAmount(event.creatorCredit.amountMinor, event.creatorCredit.currency))}</code> (ID <code>${escapeHtml(String(event.creatorCredit.creatorId))}</code>)`,
          ...(Number(event.creatorCredit.feeAmountMinor || 0) > 0
            ? [`<b>Platform Fee (${escapeHtml(String(event.creatorCredit.feePercent ?? 0))}%):</b> <code>${escapeHtml(fmtAmount(event.creatorCredit.feeAmountMinor, event.creatorCredit.currency))}</code>`]
            : []),
        ] : []),
        ...(event.transactionId ? [`<b>Tx ID:</b> <code>#${escapeHtml(String(event.transactionId))}</code>`] : []),
      ];
      break;
    }
    case 'paid_file_purchased': {
      header = '🏷 <b>Paid File Purchased</b>';
      lines = [
        `<b>Buyer:</b> ${fmtUser(event.userId, event.username, event.firstName)}`,
        ...(event.referenceCode ? [`<b>Link:</b> <code>${sanitizeLineText(event.referenceCode, 64)}</code>`] : []),
        `<b>Amount:</b> <code>${escapeHtml(fmtAmount(event.amountMinor, event.currency))}</code>`,
        `<b>Method:</b> ${fmtMethod(event.method)}`,
        ...(event.creatorCredit ? [
          `<b>Creator Credited:</b> <code>${escapeHtml(fmtAmount(event.creatorCredit.amountMinor, event.creatorCredit.currency))}</code> (ID <code>${escapeHtml(String(event.creatorCredit.creatorId))}</code>)`,
          ...(Number(event.creatorCredit.feeAmountMinor || 0) > 0
            ? [`<b>Platform Fee (${escapeHtml(String(event.creatorCredit.feePercent ?? 0))}%):</b> <code>${escapeHtml(fmtAmount(event.creatorCredit.feeAmountMinor, event.creatorCredit.currency))}</code>`]
            : []),
        ] : []),
        ...(event.transactionId ? [`<b>Tx ID:</b> <code>#${escapeHtml(String(event.transactionId))}</code>`] : []),
      ];
      break;
    }
    case 'paid_batch_purchased': {
      header = '📚 <b>Paid Batch Purchased</b>';
      lines = [
        `<b>Buyer:</b> ${fmtUser(event.userId, event.username, event.firstName)}`,
        ...(event.referenceCode ? [`<b>Batch:</b> <code>${sanitizeLineText(event.referenceCode, 64)}</code>`] : []),
        ...(event.fileCount ? [`<b>Files:</b> <code>${Number(event.fileCount)}</code>`] : []),
        `<b>Amount:</b> <code>${escapeHtml(fmtAmount(event.amountMinor, event.currency))}</code>`,
        `<b>Method:</b> ${fmtMethod(event.method)}`,
        ...(event.creatorCredit ? [
          `<b>Creator Credited:</b> <code>${escapeHtml(fmtAmount(event.creatorCredit.amountMinor, event.creatorCredit.currency))}</code> (ID <code>${escapeHtml(String(event.creatorCredit.creatorId))}</code>)`,
          ...(Number(event.creatorCredit.feeAmountMinor || 0) > 0
            ? [`<b>Platform Fee (${escapeHtml(String(event.creatorCredit.feePercent ?? 0))}%):</b> <code>${escapeHtml(fmtAmount(event.creatorCredit.feeAmountMinor, event.creatorCredit.currency))}</code>`]
            : []),
        ] : []),
        ...(event.transactionId ? [`<b>Tx ID:</b> <code>#${escapeHtml(String(event.transactionId))}</code>`] : []),
      ];
      break;
    }
    case 'bot_slot_purchased': {
      header = '🤖 <b>Delivery Bot Slot Purchased</b>';
      lines = [
        `<b>Buyer:</b> ${fmtUser(event.userId, event.username, event.firstName)}`,
        `<b>Amount:</b> <code>${escapeHtml(fmtAmount(event.amountMinor, event.currency))}</code>`,
        `<b>Method:</b> ${fmtMethod(event.method)}`,
        ...(event.extraSlots !== undefined ? [`<b>Total Extra Slots:</b> <code>${escapeHtml(String(event.extraSlots))}</code>`] : []),
        ...(event.transactionId ? [`<b>Tx ID:</b> <code>#${escapeHtml(String(event.transactionId))}</code>`] : []),
      ];
      break;
    }
    case 'withdrawal_requested': {
      header = '💸 <b>Withdrawal Requested</b>';
      lines = [
        `<b>Request:</b> <code>#${escapeHtml(String(event.withdrawalId ?? ''))}</code>`,
        `<b>Creator:</b> ${fmtUser(event.userId, event.username, event.firstName)}`,
        `<b>Amount:</b> <code>${escapeHtml(fmtAmount(event.amountMinor, event.currency))}</code>`,
        ...(event.upiId ? [`<b>UPI ID:</b> <code>${sanitizeLineText(event.upiId, 80)}</code>`] : []),
      ];
      break;
    }
    case 'withdrawal_paid': {
      header = '✅ <b>Withdrawal Paid</b>';
      lines = [
        `<b>Request:</b> <code>#${escapeHtml(String(event.withdrawalId ?? ''))}</code>`,
        `<b>Creator:</b> ${fmtUser(event.userId)}`,
        `<b>Amount:</b> <code>${escapeHtml(fmtAmount(event.amountMinor, event.currency))}</code>`,
        ...(event.payoutReference ? [`<b>UTR / Ref:</b> <code>${sanitizeLineText(event.payoutReference, 80)}</code>`] : []),
      ];
      break;
    }
    case 'withdrawal_rejected': {
      header = '❌ <b>Withdrawal Rejected &amp; Refunded</b>';
      lines = [
        `<b>Request:</b> <code>#${escapeHtml(String(event.withdrawalId ?? ''))}</code>`,
        `<b>Creator:</b> ${fmtUser(event.userId)}`,
        `<b>Amount:</b> <code>${escapeHtml(fmtAmount(event.amountMinor, event.currency))}</code>`,
        ...(event.reason ? [`<b>Reason:</b> ${sanitizeLineText(event.reason, 200)}`] : []),
      ];
      break;
    }
    case 'delivery_bot_added': {
      header = '🤖 <b>Delivery Bot Connected</b>';
      lines = [
        `<b>Bot:</b> @${sanitizeLineText(String(event.botUsername ?? 'unknown').replace(/^@/, ''), 64)}`,
        `<b>Owner:</b> ${event.ownerId ? fmtUser(event.ownerId) : 'Platform Owner'}`,
      ];
      break;
    }
    case 'force_sub_join_request': {
      header = '📩 <b>Force-Sub Join Request</b>';
      lines = [
        `<b>User:</b> ${fmtUser(event.user ?? event.userId, event.username, event.firstName)}`,
        `<b>Channel:</b> ${event.channelTitle ? `${sanitizeLineText(event.channelTitle, 80)} ` : ''}(<code>${escapeHtml(String(event.chatId ?? ''))}</code>)`,
      ];
      break;
    }
    case 'log_channel_test': {
      header = '✅ <b>Log Channel Verified</b>';
      lines = [
        'All bot events (new users, purchases, withdrawals, bot connections, join requests) will be posted here.',
      ];
      break;
    }
    default: {
      if (event.title) header = `📌 <b>${sanitizeLineText(event.title, 80)}</b>`;
      if (event.message) lines = [sanitizeLineText(event.message, 800)];
      break;
    }
  }

  const text = [header, '━━━━━━━━━━━━━━━━━━', ...lines, '', `🕒 <i>${time}</i>`].join('\n');
  return text.length > TELEGRAM_MAX_TEXT ? text.slice(0, TELEGRAM_MAX_TEXT - 1) + '…' : text;
}

export async function postBotLog(telegram, pool, event, logger = null) {
  if (!telegram || typeof telegram.sendMessage !== 'function' || !pool) return false;
  try {
    const settings = await getLogChannelSettings(pool);
    if (!settings?.enabled || !settings.chatId) return false;
    const text = formatBotLogMessage(event);
    await telegram.sendMessage(settings.chatId, text, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
    return true;
  } catch (error) {
    logger?.warn?.({ eventType: event?.type, error: String(error?.message ?? error).slice(0, 160) }, 'Bot log channel post failed');
    return false;
  }
}

export async function sendLogChannelTest(telegram, chatId) {
  const text = formatBotLogMessage({ type: 'log_channel_test' });
  await telegram.sendMessage(chatId, text, {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
}

export async function emitPaymentLog(telegram, pool, fulfilled, logger = null) {
  if (!fulfilled || !fulfilled.applied || fulfilled.alreadyApplied) return false;
  const summary = fulfilled.paymentSummary ?? {};
  const base = {
    userId: fulfilled.userId,
    transactionId: fulfilled.transactionId,
    method: summary.method,
    amountMinor: summary.amountMinor,
    currency: summary.currency,
    creatorCredit: fulfilled.creatorCredit ?? null,
  };
  if (fulfilled.type === 'premium') {
    return postBotLog(telegram, pool, {
      ...base,
      type: 'premium_purchased',
      isCreatorPlan: Boolean(fulfilled.ownerTelegramId),
      planName: fulfilled.plan ?? summary.planName,
      days: fulfilled.days,
    }, logger);
  }
  if (fulfilled.type === 'paid_file') {
    return postBotLog(telegram, pool, {
      ...base,
      type: 'paid_file_purchased',
      referenceCode: fulfilled.creatorCredit?.referenceCode ?? summary.referenceCode ?? null,
    }, logger);
  }
  if (fulfilled.type === 'paid_batch') {
    return postBotLog(telegram, pool, {
      ...base,
      type: 'paid_batch_purchased',
      referenceCode: fulfilled.creatorCredit?.referenceCode ?? summary.referenceCode ?? null,
      fileCount: fulfilled.fileCount,
    }, logger);
  }
  if (fulfilled.type === 'bot_slot') {
    return postBotLog(telegram, pool, {
      ...base,
      type: 'bot_slot_purchased',
      extraSlots: fulfilled.extraSlots,
    }, logger);
  }
  return false;
}
