import { escapeHtml, getCommandArgs } from './telegram-utils.js';
import {
  ROOT_OWNER_ID,
  listPlatformOwners,
  addPlatformOwner,
  removePlatformOwner,
} from '../access/owner-repository.js';

export function registerOwnerManagementCommands(adminBot, pool, config, logger) {
  const getRootIds = () => (Array.isArray(config?.rootOwnerIds) ? config.rootOwnerIds : [ROOT_OWNER_ID]);
  const getLiveIds = () => (Array.isArray(config?.adminIds) ? config.adminIds : null);

  adminBot.command('owners', async (ctx) => {
    try {
      const owners = await listPlatformOwners(pool, getRootIds());
      const lines = owners.map((o) => {
        const badge = o.source === 'root' ? '🛡 Root' : o.source === 'env' ? '🔒 Env' : '👤 Co-owner';
        const name = o.label ? ` — ${escapeHtml(o.label)}` : (o.username ? ` — @${escapeHtml(o.username)}` : '');
        return `• <code>${escapeHtml(o.telegramId)}</code> (${badge})${name}`;
      });
      await ctx.reply(
        [
          '👑 <b>Platform Owners</b>',
          '━━━━━━━━━━━━━━━━━━',
          ...lines,
          '',
          'Add: <code>/addowner &lt;telegram_id&gt; [label]</code>',
          'Remove: <code>/removeowner &lt;telegram_id&gt;</code>',
        ].join('\n'),
        { parse_mode: 'HTML' },
      );
    } catch (error) {
      logger?.warn?.({ error: error.message }, 'Failed to list platform owners');
      await ctx.reply(`❌ Could not load owners: ${error.message}`);
    }
  });

  adminBot.command('addowner', async (ctx) => {
    const args = getCommandArgs(ctx);
    const [targetId, ...labelParts] = args;
    if (!targetId) {
      return ctx.reply('Usage: <code>/addowner &lt;telegram_id&gt; [optional label]</code>', { parse_mode: 'HTML' });
    }
    try {
      const label = labelParts.join(' ').trim() || null;
      const result = await addPlatformOwner(pool, {
        telegramId: targetId,
        label,
        addedBy: ctx.from?.id ?? null,
        rootOwnerIds: getRootIds(),
        liveAdminIds: getLiveIds(),
      });
      return ctx.reply(
        `✅ Owner <code>${escapeHtml(result.owner?.telegramId || targetId)}</code> added and active immediately.`,
        { parse_mode: 'HTML' },
      );
    } catch (error) {
      return ctx.reply(`❌ ${escapeHtml(error.message)}`, { parse_mode: 'HTML' });
    }
  });

  adminBot.command('removeowner', async (ctx) => {
    const [targetId] = getCommandArgs(ctx);
    if (!targetId) {
      return ctx.reply('Usage: <code>/removeowner &lt;telegram_id&gt;</code>', { parse_mode: 'HTML' });
    }
    try {
      await removePlatformOwner(pool, targetId, {
        actorId: ctx.from?.id ?? null,
        rootOwnerIds: getRootIds(),
        liveAdminIds: getLiveIds(),
      });
      return ctx.reply(`✅ Owner <code>${escapeHtml(targetId)}</code> removed immediately.`, { parse_mode: 'HTML' });
    } catch (error) {
      return ctx.reply(`❌ ${escapeHtml(error.message)}`, { parse_mode: 'HTML' });
    }
  });
}
