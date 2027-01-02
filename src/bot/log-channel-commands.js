import { isAdmin } from './admin-guard.js';
import {
  clearLogChannelSettings,
  getLogChannelSettings,
  readLogChannelInput,
  saveLogChannelSettings,
  sendLogChannelTest,
  setLogChannelEnabled,
  validateLogChannel,
} from './log-channel.js';

export function registerLogChannelCommands(bot, config, pool, logger = null) {
  const pending = new Map();
  const allowed = (ctx) => ctx.chat?.type === 'private' && isAdmin(ctx.from?.id, config.adminIds);
  const guard = (handler) => async (ctx) => {
    if (!allowed(ctx)) {
      if (ctx.callbackQuery) {
        return ctx.answerCbQuery('Only platform owners in private chat.', { show_alert: true });
      }
      return ctx.reply('🔒 Log channel controls are restricted to platform owners in private chat.');
    }
    return handler(ctx);
  };
  const ack = async (ctx) => {
    if (ctx.callbackQuery) await ctx.answerCbQuery().catch(() => {});
  };
  const key = (ctx) => String(ctx.from?.id);

  const safeError = (error) => {
    const message = String(error?.message ?? '');
    return /^(Send a private|Choose a private|Add the main bot|You must be an administrator|Could not access the channel|Set a private log channel|Invalid private log channel)/.test(message)
      ? message
      : 'Could not update or test the log channel. Check the channel ID and bot permissions.';
  };

  const menuKeyboard = (s) => {
    const rows = [
      [{ text: s?.chatId ? '✏ Change log channel' : '➕ Set log channel', callback_data: 'log:set' }],
    ];
    if (s?.chatId) {
      rows.push([
        { text: '🧪 Send test log', callback_data: 'log:test' },
        { text: s.enabled ? '⏸ Pause logs' : '▶️ Resume logs', callback_data: 'log:toggle' },
      ]);
      rows.push([{ text: '🗑 Remove log channel', callback_data: 'log:clear' }]);
    }
    rows.push([
      { text: '↻ Refresh', callback_data: 'log:menu' },
      { text: '← Tools & Settings', callback_data: 'cc:cat:tools' },
    ]);
    return { inline_keyboard: rows };
  };

  const replyStatus = async (ctx) => {
    pending.delete(key(ctx));
    await ack(ctx);
    const s = await getLogChannelSettings(pool, { bypassCache: true });
    const statusLabel = s?.enabled
      ? '🟢 Active'
      : (s?.chatId ? '⏸ Paused' : '⚪ Not configured');
    const lines = [
      '📡 FILESTORE · BOT LOG CHANNEL',
      '━━━━━━━━━━━━━━━━━━',
      'Status: ' + statusLabel,
      'Channel: ' + (s?.title ? `${s.title} (${s.chatId})` : (s?.chatId ?? 'Not set')),
      '',
      'Events posted automatically:',
      '• New user joins (Main Bot & Delivery Bots)',
      '• Premium & Creator Premium purchases',
      '• Paid single file & batch purchases',
      '• Delivery Bot slot purchases & connections',
      '• Withdrawal requests, approvals & rejections',
      '• Force-Sub channel join requests',
      '',
      '/logchannel — Open this menu',
    ];
    const extra = { reply_markup: menuKeyboard(s) };
    if (ctx.callbackQuery && ctx.editMessageText) {
      try {
        return await ctx.editMessageText(lines.join('\n'), extra);
      } catch (error) {
        if (String(error?.description ?? error?.message).includes('message is not modified')) return;
      }
    }
    return ctx.reply(lines.join('\n'), extra);
  };

  const prompt = async (ctx) => {
    await ack(ctx);
    for (const [id, expires] of pending) {
      if (expires <= Date.now()) pending.delete(id);
    }
    pending.set(key(ctx), Date.now() + 5 * 60_000);
    return ctx.reply(
      '📡 Set private log channel\n━━━━━━━━━━━━━━━━━━\n1. Add the main bot as administrator (Post Messages permission) in a private channel.\n2. Forward any post from that channel here, or send its numeric -100… channel ID.\n\nUser joins, purchases, and payouts are posted here securely.',
      { reply_markup: { inline_keyboard: [[{ text: 'Cancel', callback_data: 'log:menu' }]] } },
    );
  };

  const saveChannel = async (ctx, chatId) => {
    if (!chatId) {
      return ctx.reply('Send a valid -100… channel ID or forward an original channel post.');
    }
    try {
      const validated = await validateLogChannel(ctx.telegram, chatId, ctx.from.id);
      await saveLogChannelSettings(pool, { chatId: validated.chatId, title: validated.title, enabled: true }, ctx.from.id);
      pending.delete(key(ctx));
      await sendLogChannelTest(ctx.telegram, validated.chatId).catch((error) => {
        logger?.warn?.({ chatId: validated.chatId, error: error.message }, 'Initial log channel test post failed');
      });
      await ctx.reply([
        '✅ Log channel saved',
        `${validated.title} (${validated.chatId})`,
        'Live bot logging is now active.',
      ].join('\n'));
      return replyStatus(ctx);
    } catch (error) {
      return ctx.reply('⚠️ ' + safeError(error));
    }
  };

  bot.command(['logchannel', 'setlog'], guard(replyStatus));
  bot.action('log:menu', guard(replyStatus));
  bot.action('log:set', guard(prompt));

  bot.action('log:test', guard(async (ctx) => {
    await ack(ctx);
    try {
      const s = await getLogChannelSettings(pool, { bypassCache: true });
      if (!s?.chatId) return ctx.reply('Set a private log channel first.');
      const validated = await validateLogChannel(ctx.telegram, s.chatId, ctx.from.id);
      await sendLogChannelTest(ctx.telegram, validated.chatId);
      return ctx.reply(`✅ Test log sent to ${validated.title} (${validated.chatId}).`);
    } catch (error) {
      return ctx.reply('⚠️ ' + safeError(error));
    }
  }));

  bot.action('log:toggle', guard(async (ctx) => {
    await ack(ctx);
    try {
      const s = await getLogChannelSettings(pool, { bypassCache: true });
      if (!s?.chatId) return ctx.reply('Set a private log channel first.');
      const next = await setLogChannelEnabled(pool, !s.enabled, ctx.from.id);
      await ctx.reply(next.enabled ? '▶️ Bot log channel resumed.' : '⏸ Bot log channel paused.');
      return replyStatus(ctx);
    } catch (error) {
      return ctx.reply('⚠️ ' + safeError(error));
    }
  }));

  bot.action('log:clear', guard(async (ctx) => {
    await ack(ctx);
    try {
      await clearLogChannelSettings(pool);
      await ctx.reply('🗑 Log channel removed.');
      return replyStatus(ctx);
    } catch (error) {
      return ctx.reply('⚠️ ' + safeError(error));
    }
  }));

  bot.on('message', async (ctx, next) => {
    if (!allowed(ctx) || !pending.has(key(ctx))) return next();
    if (pending.get(key(ctx)) <= Date.now()) {
      pending.delete(key(ctx));
      return next();
    }
    if (String(ctx.message?.text ?? '').startsWith('/')) {
      pending.delete(key(ctx));
      return next();
    }
    return saveChannel(ctx, readLogChannelInput(ctx.message));
  });

  bot.on('callback_query', async (ctx, next) => {
    if (allowed(ctx)) pending.delete(key(ctx));
    return next();
  });
}
