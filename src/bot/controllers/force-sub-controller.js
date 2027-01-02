// Force-subscription channel callback controller.
export function registerForceSubActions(bot, context) {
  const {
    pool,
    setForceSubGlobal,
    getOwnerScope,
    safeAnswer,
    renderView,
    setPrompt,
    showForceSub,
    showForceSubDetail,
    findOwnedForceSubRow,
    validateForceSubChannel,
    generateForceSubInviteLink,
    normalizeForceSubMode,
    updateForceSubChannelMode,
    isOwnerAdmin,
    removeForceSubChannel,
    setForceSubEnabled,
  } = context;

  // Force-Sub actions
  bot.action(/^cc:fsub_g:(0|1)$/, async (ctx) => {
    const enabled = ctx.match[1] === '1';
    await setForceSubGlobal(pool, enabled, ctx.from.id, getOwnerScope(ctx));
    await safeAnswer(ctx, `Force-subscription ${enabled ? 'enabled' : 'disabled'}.`);
    await showForceSub(ctx, true);
  });

  bot.action('cc:fsub_add_menu', async (ctx) => {
    await safeAnswer(ctx);
    const botInfo = await ctx.telegram.getMe().catch(() => null);
    const botLabel = botInfo?.username ? `@${botInfo.username}` : 'this Main Bot';
    const text = [
      '🔒 Add Force-Sub Channel · Step 1 of 2',
      '━━━━━━━━━━━━━━━━━━',
      '',
      `⚠️ Before continuing, add ${botLabel} as an Administrator in your channel with the "Invite Users via Link" permission enabled.`,
      '✨ The bot will automatically generate a unique invite link for the channel!',
      '',
      '👇 Choose a Force-Sub mode:',
      '',
      '📢 Normal Mode — Direct unique invite link. Users join the channel directly to unlock files.',
      '📩 Request Mode — Join-request unique invite link. Users tap Join to send a join request and unlock files immediately (requests stay pending in your channel).',
    ].join('\n');
    await renderView(
      ctx,
      text,
      {
        inline_keyboard: [
          [{ text: '📢 Normal Mode (Direct Join)', callback_data: 'cc:fsub_pick:normal' }],
          [{ text: '📩 Request Mode (Join Request)', callback_data: 'cc:fsub_pick:request' }],
          [{ text: '← Force-Sub', callback_data: 'cc:fsub' }, { text: '🎛 Main Menu', callback_data: 'cc:home' }],
        ],
      },
      true,
    );
  });

  bot.action(/^cc:fsub_pick:(normal|request)$/, async (ctx) => {
    const mode = normalizeForceSubMode(ctx.match[1]);
    await safeAnswer(ctx);
    setPrompt(ctx.from.id, 'force_sub_add', { meta: { mode } });
    const botInfo = await ctx.telegram.getMe().catch(() => null);
    const botLabel = botInfo?.username ? `@${botInfo.username}` : 'this Main Bot';
    const modeLabel = mode === 'request' ? '📩 Request Mode (Join Request)' : '📢 Normal Mode (Direct Join)';
    const text = [
      '✏️ Interactive Input · Step 2 of 2',
      '━━━━━━━━━━━━━━━━━━',
      `🔒 Add Force-Sub Channel (${modeLabel})`,
      '',
      `1️⃣ Make ${botLabel} an Administrator in your channel (with "Invite Users via Link" permission enabled).`,
      ...(mode === 'normal'
        ? ['💡 If you use a custom Delivery Bot, add it as Administrator in the channel too.']
        : ['💡 Join requests sent through this link unlock access automatically!']),
      '2️⃣ Send the -100... channel ID, @username, or t.me link — OR simply forward any post from that channel right here.',
      '',
      '✨ A unique invite link will be generated automatically!',
    ].join('\n');
    await renderView(
      ctx,
      text,
      {
        inline_keyboard: [
          [{ text: '🔀 Change Mode', callback_data: 'cc:fsub_add_menu' }],
          [{ text: '✖ Cancel', callback_data: 'cc:cancel_prompt' }],
        ],
      },
      true,
    );
  });

  bot.action(/^cc:fsub_ch:(\d+)$/, async (ctx) => { await safeAnswer(ctx); await showForceSubDetail(ctx, Number(ctx.match[1]), true); });
  bot.action(/^cc:fsub_rm:(\d+)$/, async (ctx) => { await safeAnswer(ctx); await showForceSubDetail(ctx, Number(ctx.match[1]), true, true); });

  bot.action(/^cc:fsub_mode:(\d+):(normal|request)$/, async (ctx) => {
    const id = Number(ctx.match[1]);
    const nextMode = normalizeForceSubMode(ctx.match[2]);
    const ownerId = getOwnerScope(ctx);
    const ch = await findOwnedForceSubRow(id, ownerId);
    if (!ch) return safeAnswer(ctx, 'Channel not found.', true);
    const chatId = Number(ch.telegram_chat_id);
    try {
      const chat = await validateForceSubChannel(ctx, chatId, { requireUserAdmin: !isOwnerAdmin(ctx) });
      const joinUrl = await generateForceSubInviteLink(ctx.telegram, chat, nextMode, {
        previousLink: ch.invite_link_auto ? ch.join_url : null,
      });
      await updateForceSubChannelMode(pool, chatId, { mode: nextMode, joinUrl, inviteLinkAuto: true }, ownerId);
      await safeAnswer(
        ctx,
        nextMode === 'request'
          ? 'Switched to Request Mode & generated a new link!'
          : 'Switched to Normal Mode & generated a new link!',
        true,
      );
    } catch (error) {
      await safeAnswer(ctx, 'Could not switch mode: ' + error.message, true);
    }
    return showForceSubDetail(ctx, id, true);
  });

  bot.action(/^cc:fsub_regen:(\d+)$/, async (ctx) => {
    const id = Number(ctx.match[1]);
    const ownerId = getOwnerScope(ctx);
    const ch = await findOwnedForceSubRow(id, ownerId);
    if (!ch) return safeAnswer(ctx, 'Channel not found.', true);
    const chatId = Number(ch.telegram_chat_id);
    const mode = ch.mode === 'request' ? 'request' : 'normal';
    try {
      const chat = await validateForceSubChannel(ctx, chatId, { requireUserAdmin: !isOwnerAdmin(ctx) });
      const joinUrl = await generateForceSubInviteLink(ctx.telegram, chat, mode, {
        previousLink: ch.invite_link_auto ? ch.join_url : null,
      });
      await updateForceSubChannelMode(pool, chatId, { mode, joinUrl, inviteLinkAuto: true }, ownerId);
      await safeAnswer(ctx, 'Generated a fresh unique invite link!', true);
    } catch (error) {
      await safeAnswer(ctx, 'Could not regenerate link: ' + error.message, true);
    }
    return showForceSubDetail(ctx, id, true);
  });

  bot.action(/^cc:fsub_test:(\d+)$/, async (ctx) => {
    const id = Number(ctx.match[1]);
    const ownerId = getOwnerScope(ctx);
    const ch = await findOwnedForceSubRow(id, ownerId);
    if (!ch) return safeAnswer(ctx, 'Channel not found.', true);
    const chatId = Number(ch.telegram_chat_id);
    try {
      await validateForceSubChannel(ctx, chatId, { requireUserAdmin: !isOwnerAdmin(ctx) });
      await pool.query("UPDATE force_sub_channels SET last_test_status = 'ok', last_test_error = NULL, updated_at = NOW() WHERE id = $1", [ch.id]);
      await safeAnswer(ctx, 'Force-sub admin & invite link permission check passed!', true);
    } catch (error) {
      await pool.query("UPDATE force_sub_channels SET last_test_status = 'failed', last_test_error = $2, updated_at = NOW() WHERE id = $1", [ch.id, error.message.slice(0, 500)]).catch(() => {});
      await safeAnswer(ctx, 'Test failed: ' + error.message, true);
    }
    await showForceSubDetail(ctx, id, true);
  });

  bot.action(/^cc:fsub_(en|dis|rm_ok):(\d+)$/, async (ctx) => {
    const action = ctx.match[1];
    const id = Number(ctx.match[2]);
    const ownerId = getOwnerScope(ctx);
    const ch = await findOwnedForceSubRow(id, ownerId);
    if (!ch) return safeAnswer(ctx, 'Channel not found.', true);
    const chatId = Number(ch.telegram_chat_id);
    if (action === 'rm_ok') {
      await removeForceSubChannel(pool, chatId, ownerId);
      await safeAnswer(ctx, 'Force-sub channel removed.');
      return showForceSub(ctx, true);
    }
    await setForceSubEnabled(pool, chatId, action === 'en', ownerId);
    await safeAnswer(ctx, action === 'en' ? 'Channel enabled.' : 'Channel disabled.');
    return showForceSubDetail(ctx, id, true);
  });
}
