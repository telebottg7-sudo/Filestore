import { createPendingStarts, readStartPayload } from './pending-start.js';
import { Telegraf } from 'telegraf';
import { registerDatabaseCommands } from '../database/backup-commands.js';
import { registerLogChannelCommands } from './log-channel-commands.js';
import { postBotLog } from './log-channel.js';
import { isAdmin } from './admin-guard.js';
import { createAdminCommandRouter } from './admin-router.js';
import { escapeHtml } from './telegram-utils.js';
import { registerControlCenter } from './control-center.js';
import { upsertTelegramUser } from '../access/user-repository.js';
import { formatRevenueSummary } from '../utils/validation.js';
import { registerStorageAdminCommands } from '../storage/admin-commands.js';
import { registerFileIngestHandler } from '../storage/ingest-handler.js';
import { registerFileCommands } from '../storage/file-commands.js';
import { registerDeliveryBotManagerCommands } from '../delivery/admin-commands.js';
import { registerForceSubAdminCommands } from '../access/force-sub-admin-commands.js';
import { registerShortenerAdminCommands } from '../access/shortener-admin-commands.js';
import { registerCheckpointPolicyCommands } from '../access/checkpoint-admin-commands.js';
import { registerPremiumAdminCommands } from '../premium/admin-commands.js';
import { registerPaymentAdminCommands } from '../payments/admin-commands.js';
import { registerPaidFileAdminCommands } from '../paid-files/admin-commands.js';
import { registerPaidBatchAdminCommands } from '../paid-files/batch-admin-commands.js';
import { registerAutoDeleteCommands } from '../delivery/auto-delete-admin-commands.js';
import { registerDashboardCommands } from '../admin/dashboard-commands.js';
import { registerOwnerManagementCommands } from './owner-commands.js';
import { handleStarsPreCheckout, handleStarsSuccessfulPayment } from '../payments/telegram-stars.js';
import { recordForceSubJoinRequest } from '../access/force-sub-repository.js';
import { checkForceSubscription } from '../access/force-subscription.js';

function buildMainForceSubPrompt(missing, showStatus = false) {
  const list = missing.slice(0, 20);
  const count = list.length;
  const hasRequestMode = list.some((c) => c.mode === 'request');
  const labels = list.map((channel, index) => {
    const badge = channel.mode === 'request' ? '📩' : '📢';
    const modeHint = channel.mode === 'request' ? ' <i>• Request to Join</i>' : '';
    const errHint = showStatus && channel.checkStatus === 'check_failed'
      ? ' <i>• check temporarily unavailable</i>'
      : '';
    return `${index + 1}. ${badge} <b>${escapeHtml(channel.title ?? channel.telegram_chat_id)}</b>${modeHint}${errHint}`;
  }).join('\n');

  const rows = list.map((channel) => {
    const prefix = channel.mode === 'request' ? '📩 Request to Join ' : '📢 Join ';
    return [{ text: prefix + String(channel.title ?? 'channel').slice(0, 34), url: channel.join_url }];
  });
  rows.push([{ text: "✅ I've Joined — Verify", callback_data: 'cc:fsub_verify' }]);

  const heading = showStatus
    ? '⏳ <b>Almost There — Still Missing</b>'
    : '🔐 <b>Channel Subscription Required</b>';
  const intro = showStatus
    ? `<i>Please complete the remaining ${count === 1 ? 'channel' : 'channels'} below to continue.</i>`
    : hasRequestMode
      ? `<i>To unlock this bot, join or send a join request to the ${count === 1 ? 'channel' : 'channels'} below.</i>`
      : `<i>To unlock full access to this bot, please join the ${count === 1 ? 'channel' : 'channels'} below.</i>`;
  const sectionTitle = count === 1
    ? (showStatus ? 'Still Required' : 'Required Channel')
    : (showStatus ? `Still Required (${count})` : `Required Channels (${count})`);
  const footer = showStatus
    ? `<i>👉 Once done, tap <b>I've Joined — Verify</b> again.</i>`
    : `<b>Quick Steps</b>\n1️⃣ Tap the button${count === 1 ? '' : 's'} below to ${hasRequestMode ? 'join / request' : 'join'}\n2️⃣ Return here and tap <b>I've Joined — Verify</b>\n\n<i>✨ Access unlocks automatically once verified.</i>`;

  return {
    text: `${heading}\n━━━━━━━━━━━━━━━━━━━━\n\n${intro}\n\n<blockquote><b>${sectionTitle}</b>\n\n${labels}</blockquote>\n\n${footer}`,
    extra: { parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } },
  };
}

export const MAIN_BOT_MENU_COMMANDS = Object.freeze([
  { command: 'start', description: 'Open FileStore Hub & main menu' },
  { command: 'link', description: '🔗 Create a single file link' },
  { command: 'batch', description: '📦 Create a batch link for up to 20 files' },
  { command: 'plink', description: '💎 Create a paid single or batch link' },
  { command: 'links', description: '📋 View and manage your links' },
  { command: 'done', description: '✅ Finish collecting files for a link' },
  { command: 'cancel', description: '✖ Cancel the current action' },
  { command: 'me', description: 'View balance, earnings & withdraw UPI' },
  { command: 'guide', description: 'Step-by-step user guide & tutorial' },
  { command: 'help', description: 'Quick help & command guide' },
]);

export function createMainBot(config, logger, pool) {
  const bot = new Telegraf(config.mainBotToken);
  const pendingStarts = createPendingStarts();
  if (config.backupService) registerDatabaseCommands(bot, config, config.backupService);
  registerLogChannelCommands(bot, config, pool, logger);
  bot.use(async (ctx, next) => {
    if (ctx.chat?.type && ctx.chat.type !== 'private' && !ctx.chatJoinRequest && !isAdmin(ctx.from?.id, config.adminIds)) {
      return;
    }
    if (ctx.from?.id && !ctx.chatJoinRequest) {
      try {
        const res = await upsertTelegramUser(pool, ctx.from);
        ctx.state = ctx.state ?? {};
        ctx.state.isNewTelegramUser = Boolean(res?.isNewUser);
        if (res?.isNewUser) {
          void postBotLog(ctx.telegram, pool, { type: 'user_joined', source: 'main_bot', user: ctx.from }, logger).catch(() => {});
        }
      } catch (error) {
        logger?.warn?.({ userId: ctx.from.id, error: error.message }, 'Main Bot user upsert failed');
      }
    }
    const isOwnerCaller = !Array.isArray(config?.adminIds) || isAdmin(ctx.from?.id, config.adminIds);
    const skipForceSubGate = Boolean(
      ctx.chatJoinRequest
      || ctx.preCheckoutQuery
      || ctx.message?.successful_payment
      || ctx.callbackQuery?.data === 'cc:fsub_verify'
      || (ctx.chat?.type && ctx.chat.type !== 'private')
      || !ctx.from?.id
      || isOwnerCaller,
    );
    const incoming = readStartPayload(ctx);
    const prior = incoming !== null ? pendingStarts.get(ctx.from?.id) : null;
    const continuation = incoming !== null ? {
      payload: prior && (!incoming || incoming === prior.payload) ? prior.payload : incoming,
      isNewUser: prior && (!incoming || incoming === prior.payload) ? prior.isNewUser : ctx.state?.isNewTelegramUser,
    } : null;
    if (!skipForceSubGate) {
      try {
        const forceSub = await checkForceSubscription(ctx.telegram, pool, ctx.from.id, null);
        if (!forceSub.passed) {
          if (ctx.callbackQuery) {
            await ctx.answerCbQuery('Please join the required channel(s) first.').catch(() => {});
          }
          const prompt = buildMainForceSubPrompt(forceSub.missing);
          const sent = await ctx.reply(prompt.text, prompt.extra);
          if (continuation) pendingStarts.remember(ctx.from.id, { ...continuation, messageId: sent?.message_id });
          return;
        }
      } catch (error) {
        logger?.warn?.({ userId: ctx.from?.id, error: error.message }, 'Main Bot force-sub check failed');
        await ctx.reply('Subscription verification temporarily unavailable. Please retry.').catch(()=>{});
        return;
      }
    }
    if (continuation) {
      pendingStarts.clear(ctx.from.id);
      ctx.state ??= {};
      ctx.state.resumeStartPayload = continuation.payload;
      ctx.state.isNewTelegramUser = continuation.isNewUser;
    }
    return next();
  });

  bot.action('cc:fsub_verify', async (ctx) => {
    try {
      await ctx.answerCbQuery('Checking subscriptions… 🔍').catch(() => {});
      const result = await checkForceSubscription(ctx.telegram, pool, ctx.from.id, null);
      if (result.passed) {
        const pending = pendingStarts.take(ctx.from.id, ctx.callbackQuery?.message?.message_id);
        if (pending) {
          await ctx.editMessageText('✅ Subscription verification passed!').catch(() => {});
          return controlCenter.resumeStart(ctx, pending.payload, pending.isNewUser);
        }
        const msg = '✅ <b>Verified &amp; Unlocked!</b>\n━━━━━━━━━━━━━━━━━━━━\n\n<i>All required channels are confirmed. Tap below to open FileStore! 🚀</i>';
        const extra = {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '🎛 Main Menu', callback_data: 'cc:home' }]] },
        };
        try {
          return await ctx.editMessageText(msg, extra);
        } catch {
          return await ctx.reply(msg, extra);
        }
      }
      const prompt = buildMainForceSubPrompt(result.missing, true);
      try {
        return await ctx.editMessageText(prompt.text, prompt.extra);
      } catch {
        return await ctx.reply(prompt.text, prompt.extra);
      }
    } catch (error) {
      logger?.warn?.({ userId: ctx.from?.id, error: error.message }, 'Main Bot force-sub verify failed');
      await ctx.answerCbQuery('Verification temporarily unavailable. Try again.', { show_alert: true }).catch(() => {});
    }
  });

  let controlCenter;
  const adminRouter = createAdminCommandRouter(bot, config, logger, {
    onAdminHome: (ctx) => controlCenter.showHome(ctx, false),
    clearOtherSessions: (userId) => controlCenter?.clearAllSessions?.(userId),
  });

  controlCenter = registerControlCenter(bot, config, logger, pool, {
    adminBot: adminRouter.adminBot,
    onClearAdminPrompt: (userId) => adminRouter.clearPrompt(userId),
    hasActiveAdminPrompt: (userId) => Boolean(adminRouter.getActivePrompt(userId)),
  });

  adminRouter.adminBot.command('status', async (ctx) => {
    const results = await pool.query(
      `SELECT (SELECT COUNT(*)::int FROM users) AS tracked_users,
              (SELECT COUNT(*)::int FROM files WHERE status = $1) AS active_files,
              (SELECT COUNT(*)::int FROM premium_memberships WHERE status='active' AND starts_at <= NOW() AND (expires_at IS NULL OR expires_at > NOW())) AS premium_active,
              (SELECT COUNT(*)::int FROM payment_transactions WHERE status='applied') AS payments_applied,
              (SELECT COALESCE(jsonb_object_agg(currency, total_minor), '{}'::jsonb) FROM (SELECT currency, SUM(amount_minor)::bigint AS total_minor FROM payment_transactions WHERE status='applied' GROUP BY currency) revenue) AS revenue_by_currency`,
      ['active'],
    );
    const botInfo = ctx.botInfo ?? await ctx.telegram.getMe();
    const row = results.rows[0];
    await ctx.reply(
      [
        '📡 <b>FileStore Live Status</b>',
        '━━━━━━━━━━━━━━━━━━',
        '',
        `🤖 <b>Main Bot:</b> 🟢 Connected (<code>@${escapeHtml(botInfo.username)}</code>)`,
        '🗄 <b>Database:</b> 🟢 Connected',
        '',
        `👥 <b>Tracked Users:</b> <code>${row.tracked_users}</code>`,
        `📁 <b>Indexed Files:</b> <code>${row.active_files}</code>`,
        `💎 <b>Active Premium:</b> <code>${row.premium_active}</code>`,
        `💳 <b>Applied Payments:</b> <code>${row.payments_applied}</code>`,
        `💰 <b>Recorded Revenue:</b> <code>${escapeHtml(formatRevenueSummary(row.revenue_by_currency))}</code>`,
      ].join('\n'),
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[
            { text: '🎛 Control Center', callback_data: 'cc:home' },
            { text: '🩺 Health', callback_data: 'cc:health' },
          ]],
        },
      },
    );
  });

  registerStorageAdminCommands(bot, pool, logger, config);
  registerFileCommands(bot, pool, logger, config);
  registerFileIngestHandler(bot, pool, logger);
  registerDeliveryBotManagerCommands(bot, config.deliveryManager, logger, pool, config, adminRouter.adminBot);
  registerForceSubAdminCommands(bot, pool, logger, config);
  registerShortenerAdminCommands(bot, pool, config, logger);
  registerCheckpointPolicyCommands(bot, pool, logger, config);
  registerPaidFileAdminCommands(bot, pool, logger, config, adminRouter.adminBot);
  registerPaidBatchAdminCommands(bot, pool, logger, config, adminRouter.adminBot);

  registerPremiumAdminCommands(adminRouter.adminBot, pool, logger);
  registerPaymentAdminCommands(adminRouter.adminBot, pool, config, logger);
  registerAutoDeleteCommands(adminRouter.adminBot, pool, logger);
  registerDashboardCommands(adminRouter.adminBot, pool, logger, config);
  registerOwnerManagementCommands(adminRouter.adminBot, pool, config, logger);

  bot.on('chat_join_request', async (ctx) => {
    const req = ctx.chatJoinRequest;
    if (!req?.chat?.id || !req?.from?.id) return;
    try {
      await recordForceSubJoinRequest(pool, {
        telegramChatId: req.chat.id,
        userTelegramId: req.from.id,
        inviteLink: req.invite_link?.invite_link ?? null,
      });
      void postBotLog(ctx.telegram, pool, {
        type: 'force_sub_join_request',
        user: req.from,
        chatId: req.chat.id,
        channelTitle: req.chat.title ?? null,
      }, logger).catch(() => {});
    } catch (error) {
      logger?.warn?.({ chatId: req.chat.id, userId: req.from.id, error: error.message }, 'Failed to record Main Bot force-sub join request');
    }
  });

  bot.on('pre_checkout_query', (ctx) => handleStarsPreCheckout(bot, pool, ctx, config.mainBotToken, logger));
  bot.on('message', async (ctx, next) => {
    if (ctx.message?.successful_payment) {
      await handleStarsSuccessfulPayment(pool, ctx, config.mainBotToken, logger, config.adminIds, bot.telegram);
      return;
    }
    return next();
  });

  adminRouter.registerPromptTextHandler();
  bot.adminRouter = adminRouter;

  bot.catch((error, ctx) => {
    logger.error({ updateId: ctx.update?.update_id, error: error.message }, 'Telegram handler error');
  });
  return bot;
}
