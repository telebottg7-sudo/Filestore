import { isAdmin } from '../bot/admin-guard.js';
import { parseStorageIdentifier } from '../storage/identifier.js';
import {
  generateForceSubInviteLink,
  getCommandArgs,
  normalizeForceSubMode,
  validateForceSubChannel,
} from '../bot/telegram-utils.js';
import {
  getForceSubChannelByChatId,
  getForceSubGlobal,
  listForceSubChannels,
  removeForceSubChannel,
  saveForceSubChannel,
  setForceSubEnabled,
  setForceSubGlobal,
  updateForceSubChannelMode,
} from './force-sub-repository.js';

function parseChannelId(value) {
  const parsed = parseStorageIdentifier(value);
  if (typeof parsed !== 'number') throw new Error('Use the numeric channel ID for management commands.');
  return parsed;
}

function getCallerScope(ctx, config) {
  const isOwnerAdmin = !Array.isArray(config?.adminIds) || isAdmin(ctx.from?.id, config.adminIds);
  return {
    isOwnerAdmin,
    ownerId: isOwnerAdmin ? null : Number(ctx.from?.id),
  };
}

function formatModeLabel(mode) {
  return mode === 'request' ? '📩 Request Mode' : '📢 Normal Mode';
}

export function registerForceSubAdminCommands(bot, pool, logger, config = null) {
  bot.command('force_sub', async (ctx) => {
    try {
      const { ownerId } = getCallerScope(ctx, config);
      const globalEnabled = await getForceSubGlobal(pool, ownerId);
      const channels = await listForceSubChannels(pool, ownerId);
      if (!channels.length) {
        return ctx.reply(
          `🔒 Force-Subscription: ${globalEnabled ? '🟢 ON' : '⚪ OFF'}\n━━━━━━━━━━━━━━━━━━\n📭 No channels configured yet.\n💡 Make this bot Administrator (with Invite Users permission) in your channel, then run:\n/force_sub_add <channel_id or @username> [normal|request]`,
        );
      }
      const rows = channels.map((c) => `${c.is_enabled ? '🟢 ON' : '⚪ OFF'} · ${formatModeLabel(c.mode)} · ${c.title ?? c.telegram_chat_id}\n🆔 ID: ${c.telegram_chat_id}\n🔗 Unique Link: ${c.join_url}\n🧪 Test: ${c.last_test_status}`);
      await ctx.reply(`🔒 Force-Subscription: ${globalEnabled ? '🟢 ON' : '⚪ OFF'}\n━━━━━━━━━━━━━━━━━━\n` + rows.join('\n\n'));
    } catch (error) {
      logger.error({ error: error.message }, 'Force-subscription list failed');
      await ctx.reply('❌ Could not list force-subscription channels.');
    }
  });

  bot.command('force_sub_add', async (ctx) => {
    const [channelInput, modeArg] = getCommandArgs(ctx);
    if (!channelInput) {
      return ctx.reply('ℹ️ Usage: /force_sub_add <channel_id or @username> [normal|request]\n\n⚠️ Make this bot an Administrator (with Invite Users via Link permission) in the channel first — the bot will generate a unique invite link automatically.');
    }
    try {
      const { isOwnerAdmin, ownerId } = getCallerScope(ctx, config);
      const mode = normalizeForceSubMode(modeArg ?? 'normal');
      const chat = await validateForceSubChannel(ctx, parseStorageIdentifier(channelInput), {
        requireUserAdmin: !isOwnerAdmin,
      });
      const existing = await getForceSubChannelByChatId(pool, chat.id, ownerId).catch(() => null);
      const joinUrl = await generateForceSubInviteLink(ctx.telegram, chat, mode, {
        previousLink: existing?.invite_link_auto ? existing.join_url : null,
      });
      const saved = await saveForceSubChannel(pool, chat, joinUrl, ctx.from.id, ownerId, {
        mode,
        inviteLinkAuto: true,
      });
      await ctx.reply(
        `✅ Force-Sub Channel Saved!\n━━━━━━━━━━━━━━━━━━\n📢 ${saved.title ?? 'Channel'}\n🆔 ID: ${saved.telegram_chat_id}\n🎛 Mode: ${formatModeLabel(saved.mode)}\n🔗 Unique Invite Link: ${saved.join_url}`,
      );
    } catch (error) {
      logger.warn({ error: error.message }, 'Force-sub channel add rejected');
      await ctx.reply('❌ Could not add force-sub channel: ' + error.message);
    }
  });

  bot.command('force_sub_mode', async (ctx) => {
    const [channelIdArg, modeArg] = getCommandArgs(ctx);
    if (!channelIdArg || !modeArg) {
      return ctx.reply('ℹ️ Usage: /force_sub_mode <channel_id> <normal|request>');
    }
    try {
      const { isOwnerAdmin, ownerId } = getCallerScope(ctx, config);
      const id = parseChannelId(channelIdArg);
      const mode = normalizeForceSubMode(modeArg);
      const existing = await getForceSubChannelByChatId(pool, id, ownerId);
      if (!existing) return ctx.reply('❌ Force-sub channel not found in your scope.');
      const chat = await validateForceSubChannel(ctx, id, { requireUserAdmin: !isOwnerAdmin });
      const joinUrl = await generateForceSubInviteLink(ctx.telegram, chat, mode, {
        previousLink: existing.invite_link_auto ? existing.join_url : null,
      });
      const updated = await updateForceSubChannelMode(pool, id, {
        mode,
        joinUrl,
        inviteLinkAuto: true,
      }, ownerId);
      await ctx.reply(
        `✅ Force-Sub Mode Updated!\n━━━━━━━━━━━━━━━━━━\n📢 ${updated?.title ?? id}\n🎛 Mode: ${formatModeLabel(mode)}\n🔗 New Unique Link: ${joinUrl}`,
      );
    } catch (error) {
      await ctx.reply('❌ Could not change mode: ' + error.message);
    }
  });

  bot.command('force_sub_test', async (ctx) => {
    const { isOwnerAdmin, ownerId } = getCallerScope(ctx, config);
    const ownerClause = ownerId === null ? 'owner_telegram_id IS NULL' : 'owner_telegram_id = $2';
    const failClause = ownerId === null ? 'owner_telegram_id IS NULL' : 'owner_telegram_id = $3';
    try {
      const id = parseChannelId(getCommandArgs(ctx)[0] ?? '');
      const existing = await pool.query(
        `SELECT id FROM force_sub_channels WHERE telegram_chat_id = $1 AND ${ownerClause} LIMIT 1`,
        ownerId === null ? [id] : [id, ownerId],
      );
      if (!existing.rowCount) return ctx.reply('❌ Force-sub channel not found in your scope.');
      const chat = await validateForceSubChannel(ctx, id, { requireUserAdmin: !isOwnerAdmin });
      await pool.query(
        `UPDATE force_sub_channels SET last_test_status = 'ok', last_test_error = NULL, updated_at = NOW() WHERE telegram_chat_id = $1 AND ${ownerClause}`,
        ownerId === null ? [id] : [id, ownerId],
      );
      await ctx.reply(`✅ Force-Sub Permission Test Passed!\n━━━━━━━━━━━━━━━━━━\n📢 ${chat.title ?? chat.id}\n🛡️ Main Bot is administrator with invite link access.`);
    } catch (error) {
      const idText = getCommandArgs(ctx)[0];
      try {
        const id = parseChannelId(idText ?? '');
        await pool.query(
          `UPDATE force_sub_channels SET last_test_status = 'failed', last_test_error = $2, updated_at = NOW() WHERE telegram_chat_id = $1 AND ${failClause}`,
          ownerId === null ? [id, error.message.slice(0, 500)] : [id, error.message.slice(0, 500), ownerId],
        );
      } catch {}
      await ctx.reply('❌ Force-sub test failed: ' + error.message);
    }
  });

  bot.command('force_sub_enable', async (ctx) => {
    try {
      const { ownerId } = getCallerScope(ctx, config);
      const id = parseChannelId(getCommandArgs(ctx)[0] ?? '');
      if (!await setForceSubEnabled(pool, id, true, ownerId)) return ctx.reply('❌ Channel not found.');
      await ctx.reply('🟢 Force-sub channel enabled.');
    } catch { await ctx.reply('ℹ️ Usage: /force_sub_enable <channel_id>'); }
  });

  bot.command('force_sub_disable', async (ctx) => {
    try {
      const { ownerId } = getCallerScope(ctx, config);
      const id = parseChannelId(getCommandArgs(ctx)[0] ?? '');
      if (!await setForceSubEnabled(pool, id, false, ownerId)) return ctx.reply('❌ Channel not found.');
      await ctx.reply('⚪ Force-sub channel disabled.');
    } catch { await ctx.reply('ℹ️ Usage: /force_sub_disable <channel_id>'); }
  });

  bot.command('force_sub_remove', async (ctx) => {
    try {
      const { ownerId } = getCallerScope(ctx, config);
      const id = parseChannelId(getCommandArgs(ctx)[0] ?? '');
      if (!await removeForceSubChannel(pool, id, ownerId)) return ctx.reply('❌ Channel not found.');
      await ctx.reply('🗑️ Force-sub channel removed.');
    } catch { await ctx.reply('ℹ️ Usage: /force_sub_remove <channel_id>'); }
  });

  bot.command('force_sub_global_on', async (ctx) => {
    try {
      const { isOwnerAdmin, ownerId } = getCallerScope(ctx, config);
      await setForceSubGlobal(pool, true, ctx.from.id, ownerId);
      await ctx.reply(isOwnerAdmin ? '🟢 Global force-subscription enabled!' : '🟢 Force-subscription enabled for your links!');
    } catch (error) {
      logger.error({ error: error.message }, 'Force-sub global enable failed');
      await ctx.reply('❌ Could not enable force-subscription.');
    }
  });

  bot.command('force_sub_global_off', async (ctx) => {
    try {
      const { isOwnerAdmin, ownerId } = getCallerScope(ctx, config);
      await setForceSubGlobal(pool, false, ctx.from.id, ownerId);
      await ctx.reply(isOwnerAdmin ? '⚪ Global force-subscription disabled.' : '⚪ Force-subscription disabled for your links.');
    } catch (error) {
      logger.error({ error: error.message }, 'Force-sub global disable failed');
      await ctx.reply('❌ Could not disable force-subscription.');
    }
  });
}
