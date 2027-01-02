import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { checkForceSubscription, isTelegramMember } from '../src/access/force-subscription.js';
import { saveForceSubChannel } from '../src/access/force-sub-repository.js';
import {
  generateForceSubInviteLink,
  normalizeForceSubMode,
  validateForceSubChannel,
} from '../src/bot/telegram-utils.js';
import { createMainBot } from '../src/bot/main.js';
import { createDeliveryBot } from '../src/delivery/bot.js';
import { startHttpServer } from '../src/server.js';
import { issueOrRegenerateAccessToken } from '../src/web/token-repository.js';

test('accepts subscribed and admin members', () => {
  assert.equal(isTelegramMember({ status: 'member' }), true);
  assert.equal(isTelegramMember({ status: 'administrator' }), true);
  assert.equal(isTelegramMember({ status: 'creator' }), true);
});

test('accepts restricted member only when is_member is true', () => {
  assert.equal(isTelegramMember({ status: 'restricted', is_member: true }), true);
  assert.equal(isTelegramMember({ status: 'restricted', is_member: false }), false);
});

test('rejects absent, left, and kicked members', () => {
  assert.equal(isTelegramMember(null), false);
  assert.equal(isTelegramMember({ status: 'left' }), false);
  assert.equal(isTelegramMember({ status: 'kicked' }), false);
});

test('034_force_sub_modes.sql defines mode column and force_sub_join_requests table', async () => {
  const sql = await readFile(new URL('../src/database/migrations/034_force_sub_modes.sql', import.meta.url), 'utf8');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS mode TEXT NOT NULL DEFAULT 'normal'/);
  assert.match(sql, /CHECK \(mode IN \('normal', 'request'\)\)/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS force_sub_join_requests/);
});

test('validateForceSubChannel rejects missing Invite Users permission and generates unique mode-specific links', async () => {
  await assert.rejects(
    () => validateForceSubChannel({
      telegram: {
        getMe: async () => ({ id: 999, username: 'MainBot' }),
        getChat: async () => ({ id: -100123, type: 'channel', title: 'VIP' }),
        getChatMember: async () => ({ status: 'administrator', can_invite_users: false }),
      },
    }, '-100123'),
    /Invite Users via Link/,
  );

  const calls = [];
  const telegram = {
    async createChatInviteLink(chatId, opts) {
      calls.push({ op: 'create', chatId, opts });
      return {
        invite_link: opts.creates_join_request
          ? 'https://t.me/+reqUnique123'
          : 'https://t.me/+normUnique123',
      };
    },
    async revokeChatInviteLink(chatId, link) {
      calls.push({ op: 'revoke', chatId, link });
      return true;
    },
  };

  assert.equal(normalizeForceSubMode('normal'), 'normal');
  assert.equal(normalizeForceSubMode('request'), 'request');
  assert.throws(() => normalizeForceSubMode('invalid'), /normal.*request/i);

  const normalUrl = await generateForceSubInviteLink(telegram, { id: -100123 }, 'normal');
  assert.equal(normalUrl, 'https://t.me/+normUnique123');
  assert.equal(calls[0].opts.creates_join_request, false);

  const requestUrl = await generateForceSubInviteLink(telegram, { id: -100123 }, 'request', {
    previousLink: normalUrl,
  });
  assert.equal(requestUrl, 'https://t.me/+reqUnique123');
  assert.deepEqual(calls[1], { op: 'revoke', chatId: -100123, link: 'https://t.me/+normUnique123' });
  assert.equal(calls[2].opts.creates_join_request, true);
});

test('checkForceSubscription passes Request Mode users with recorded join request while blocking kicked or unrequested users', async () => {
  const requests = new Set(['-100999:42']);
  const pool = {
    async query(sql, params = []) {
      const n = sql.replace(/\s+/g, ' ').trim();
      if (n.includes('FROM user_creator_settings')) {
        return { rows: [{ force_sub_enabled: true }], rowCount: 1 };
      }
      if (n.includes('FROM force_sub_channels')) {
        return {
          rows: [
            { id: 1, telegram_chat_id: -100999, title: 'Req Chan', username: null, join_url: 'https://t.me/+req1', mode: 'request' },
            { id: 2, telegram_chat_id: -100888, title: 'Norm Chan', username: null, join_url: 'https://t.me/+norm2', mode: 'normal' },
          ],
          rowCount: 2,
        };
      }
      if (n.includes('FROM force_sub_join_requests')) {
        const key = `${params[0]}:${params[1]}`;
        return { rows: requests.has(key) ? [{ '?column?': 1 }] : [], rowCount: requests.has(key) ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  // User 42: left Req Chan (but sent join request!) and is member of Norm Chan -> PASSES
  const passRes = await checkForceSubscription({
    async getChatMember(chatId) {
      return chatId === -100999 ? { status: 'left' } : { status: 'member' };
    },
  }, pool, 42, 7001);
  assert.equal(passRes.passed, true);
  assert.equal(passRes.missing.length, 0);

  // User 42 kicked from Req Chan -> BLOCKED even with prior join request
  const kickedRes = await checkForceSubscription({
    async getChatMember(chatId) {
      return chatId === -100999 ? { status: 'kicked' } : { status: 'member' };
    },
  }, pool, 42, 7001);
  assert.equal(kickedRes.passed, false);
  assert.equal(kickedRes.missing.length, 1);
  assert.equal(kickedRes.missing[0].mode, 'request');

  // User 99 never sent join request and is not member -> BLOCKED on Req Chan
  const unrequestedRes = await checkForceSubscription({
    async getChatMember(chatId) {
      return chatId === -100999 ? { status: 'left' } : { status: 'member' };
    },
  }, pool, 99, 7001);
  assert.equal(unrequestedRes.passed, false);
  assert.equal(unrequestedRes.missing.length, 1);
  assert.equal(unrequestedRes.missing[0].telegram_chat_id, -100999);
});

test('Main Bot and Delivery Bot record chat_join_request updates in force_sub_join_requests', async () => {
  const recorded = [];
  const pool = {
    async query(sql, params = []) {
      if (sql.includes('INSERT INTO force_sub_join_requests')) {
        recorded.push({ chatId: Number(params[0]), userId: Number(params[1]), link: params[2], botId: params[3] });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('INSERT INTO users')) return { rows: [{ is_new_user: false }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  const logger = { info() {}, warn() {}, error() {} };
  const mainBot = createMainBot({ mainBotToken: '123:main', adminIds: [1], deliveryManager: { list: async () => [] } }, logger, pool);
  mainBot.botInfo = { id: 100, is_bot: true, first_name: 'Main', username: 'MainBot' };

  await mainBot.handleUpdate({
    update_id: 1,
    chat_join_request: {
      chat: { id: -100777, type: 'channel', title: 'Secret Vault' },
      from: { id: 55501, is_bot: false, first_name: 'Alice' },
      date: 1700000000,
      invite_link: { invite_link: 'https://t.me/+reqJoin1' },
    },
  });

  const deliveryHandle = createDeliveryBot({ adminIds: [1], tokenEncryptionKey: randomBytes(32).toString('base64') }, logger, pool, '456:deliv', { deliveryBotId: 9 });
  deliveryHandle.bot.botInfo = { id: 200, is_bot: true, first_name: 'Deliv', username: 'DelivBot' };

  await deliveryHandle.bot.handleUpdate({
    update_id: 2,
    chat_join_request: {
      chat: { id: -100778, type: 'channel', title: 'Creator Vault' },
      from: { id: 55502, is_bot: false, first_name: 'Bob' },
      date: 1700000001,
      invite_link: { invite_link: 'https://t.me/+reqJoin2' },
    },
  });

  assert.equal(recorded.length, 2);
  assert.deepEqual(recorded[0], { chatId: -100777, userId: 55501, link: 'https://t.me/+reqJoin1', botId: null });
  assert.deepEqual(recorded[1], { chatId: -100778, userId: 55502, link: 'https://t.me/+reqJoin2', botId: 9 });
});

test('Web Control Panel auto-generates unique force-sub links and switches between Normal and Request modes', async () => {
  const creatorId = 81001;
  const tokens = new Map();
  const forceSubRows = [];
  const revokedLinks = [];

  const pool = {
    async query(sql, params = []) {
      const n = sql.replace(/\s+/g, ' ').trim();
      if (n.includes('INSERT INTO web_access_tokens')) {
        const row = { telegram_user_id: params[0], token_hash: params[1], token_prefix: params[2], is_revoked: false, rotated_at: new Date(), last_used_at: null };
        tokens.set(params[1], row);
        return { rows: [row], rowCount: 1 };
      }
      if (n.includes('FROM web_access_tokens t') && n.includes('t.token_hash = $1')) {
        const hit = tokens.get(params[0]);
        if (!hit) return { rows: [], rowCount: 0 };
        return { rows: [{ ...hit, username: 'creator_a', first_name: 'Creator A' }], rowCount: 1 };
      }
      if (n.includes('INSERT INTO force_sub_channels')) {
        const row = {
          id: forceSubRows.length + 1,
          telegram_chat_id: Number(params[0]),
          title: params[1],
          username: params[2],
          join_url: params[3],
          is_enabled: true,
          last_test_status: 'ok',
          owner_telegram_id: Number(params[5]),
          mode: params[6] || 'normal',
          invite_link_auto: Boolean(params[7]),
        };
        forceSubRows.push(row);
        return { rows: [row], rowCount: 1 };
      }
      if (n.includes('UPDATE force_sub_channels SET mode = $2')) {
        const hit = forceSubRows.find((r) => r.telegram_chat_id === Number(params[0]) && r.owner_telegram_id === Number(params[4]));
        if (!hit) return { rows: [], rowCount: 0 };
        hit.mode = params[1];
        hit.join_url = params[2];
        hit.invite_link_auto = Boolean(params[3]);
        return { rows: [hit], rowCount: 1 };
      }
      if (n.includes('FROM force_sub_channels WHERE telegram_chat_id = $1 AND owner_telegram_id = $2')) {
        const hit = forceSubRows.find((r) => r.telegram_chat_id === Number(params[0]) && r.owner_telegram_id === Number(params[1]));
        return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
      }
      if (n.includes('FROM force_sub_channels WHERE owner_telegram_id = $1')) {
        const rows = forceSubRows.filter((r) => r.owner_telegram_id === Number(params[0]));
        return { rows, rowCount: rows.length };
      }
      if (n.includes('FROM force_sub_channels WHERE telegram_chat_id = $1 LIMIT 20')) {
        const rows = forceSubRows.filter((r) => r.telegram_chat_id === Number(params[0]));
        return { rows, rowCount: rows.length };
      }
      if (n.includes('FROM user_creator_settings')) {
        return { rows: [{ force_sub_enabled: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const issued = await issueOrRegenerateAccessToken(pool, creatorId, { username: 'creator_a', first_name: 'Creator A' });
  let linkSeq = 0;
  const notifyTelegram = {
    async getMe() { return { id: 777, username: 'MainBot' }; },
    async getChat() { return { id: -100666555, type: 'channel', title: 'Private Vault', username: null }; },
    async getChatMember() { return { status: 'administrator', can_invite_users: true }; },
    async createChatInviteLink(chatId, opts) {
      linkSeq += 1;
      return { invite_link: `https://t.me/+${opts.creates_join_request ? 'req' : 'norm'}_${linkSeq}` };
    },
    async revokeChatInviteLink(chatId, link) {
      revokedLinks.push({ chatId, link });
      return true;
    },
  };

  const server = await startHttpServer({
    port: 0,
    nodeEnv: 'test',
    database: 'connected',
    telegram: 'connected',
    delivery: 'connected',
    botUsername: 'MainBot',
    pool,
    notifyTelegram,
    config: { adminIds: [1], tokenEncryptionKey: randomBytes(32).toString('base64') },
  }, { info() {}, warn() {}, error() {} });

  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const headers = { Authorization: `Bearer ${issued.token}`, 'Content-Type': 'application/json' };

    const addRes = await fetch(`${base}/api/panel/channels/force_sub`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ channelInput: '-100666555', mode: 'request' }),
    });
    assert.equal(addRes.status, 201);
    const addJson = await addRes.json();
    assert.equal(addJson.channel.mode, 'request');
    assert.equal(addJson.channel.joinUrl, 'https://t.me/+req_1');
    assert.equal(addJson.channel.inviteLinkAuto, true);

    const switchRes = await fetch(`${base}/api/panel/channels/force_sub/-100666555`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ mode: 'normal' }),
    });
    assert.equal(switchRes.status, 200);
    const switchJson = await switchRes.json();
    assert.equal(switchJson.mode, 'normal');
    assert.equal(switchJson.joinUrl, 'https://t.me/+norm_2');
    assert.deepEqual(revokedLinks, [{ chatId: -100666555, link: 'https://t.me/+req_1' }]);

    const regenRes = await fetch(`${base}/api/panel/channels/force_sub/-100666555`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ regenerateLink: true }),
    });
    assert.equal(regenRes.status, 200);
    const regenJson = await regenRes.json();
    assert.equal(regenJson.mode, 'normal');
    assert.equal(regenJson.joinUrl, 'https://t.me/+norm_3');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('saveForceSubChannel auto-enables creator Force-Sub gate when adding a channel', async () => {
  const queries = [];
  const pool = {
    async query(sql, params = []) {
      const n = sql.replace(/\s+/g, ' ').trim();
      queries.push({ sql: n, params });
      if (n.includes('FROM force_sub_channels WHERE telegram_chat_id = $1 LIMIT 20')) {
        return { rows: [], rowCount: 0 };
      }
      if (n.includes('INSERT INTO force_sub_channels')) {
        return {
          rows: [{
            id: 1,
            telegram_chat_id: params[0],
            title: params[1],
            username: params[2],
            join_url: params[3],
            is_enabled: true,
            owner_telegram_id: params[5],
            mode: params[6],
            invite_link_auto: params[7],
          }],
          rowCount: 1,
        };
      }
      if (n.includes('INSERT INTO user_creator_settings')) {
        return {
          rows: [{ user_telegram_id: params[0], force_sub_enabled: params[1] }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const saved = await saveForceSubChannel(
    pool,
    { id: -100333444, title: 'Creator Channel', username: null },
    'https://t.me/+unique1',
    9100,
    9100,
    { mode: 'normal', inviteLinkAuto: true },
  );
  assert.equal(saved.owner_telegram_id, 9100);
  const autoEnableQuery = queries.find((q) => q.sql.includes('INSERT INTO user_creator_settings'));
  assert.ok(autoEnableQuery, 'Expected saveForceSubChannel to enable creator force_sub_enabled');
  assert.deepEqual(autoEnableQuery.params, [9100, true]);
});

test('Delivery Bot enforces Owner global Force-Sub channels with Main Bot fallback on /start, share links, and fs_verify', async () => {
  const joinedUsers = new Set();
  const queuedJobs = [];
  const replies = [];
  const edited = [];

  const pool = {
    async connect() {
      return {
        async query(sql) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [], rowCount: 0 };
          if (sql.includes('INSERT INTO delivery_jobs')) {
            queuedJobs.push(1);
            return { rows: [{ id: queuedJobs.length }], rowCount: 1 };
          }
          return { rows: [{ id: 1 }], rowCount: 1 };
        },
        release() {},
      };
    },
    async query(sql, params = []) {
      const n = sql.replace(/\s+/g, ' ').trim();
      if (n.includes("FROM app_settings WHERE key = 'force_sub_enabled'")) {
        return { rows: [{ value: true }], rowCount: 1 };
      }
      if (n.includes('FROM force_sub_channels') && n.includes('owner_telegram_id IS NULL')) {
        return {
          rows: [{
            id: 1,
            telegram_chat_id: -1005001,
            title: 'Owner Mandatory Channel',
            username: null,
            join_url: 'https://t.me/+ownerFsub',
            mode: 'normal',
          }],
          rowCount: 1,
        };
      }
      if (n.includes('FROM share_links WHERE link_code')) {
        return {
          rows: [{ id: 10, link_code: 's_owner1', link_type: 'single', title: 'Owner File', is_enabled: true, created_by: 1 }],
          rowCount: 1,
        };
      }
      if (n.includes('FROM share_link_items i')) {
        return {
          rows: [{
            position: 1,
            file_id: 55,
            file_code: 'OWN55',
            file_name: 'Guide.pdf',
            file_type: 'document',
            file_size: 1000,
            file_status: 'active',
            telegram_message_id: 12,
            storage_chat_id: -100999,
            storage_channel_enabled: true,
          }],
          rowCount: 1,
        };
      }
      if (n.includes('FROM access_grants') || n.includes('FROM premium_memberships') || n.includes('FROM paid_file_links')) {
        return { rows: [{ locked: false }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  // Simulate Delivery Bot NOT being admin in the private Force-Sub channel,
  // while Main Bot (notifyTelegram) IS admin and sees membership accurately.
  const runtime = createDeliveryBot(
    {
      adminIds: [1],
      deliveryBotToken: '123456:TESTTOKEN',
      notifyTelegram: {
        async getMe() { return { username: 'MainBot' }; },
        async getChatMember(chatId, userId) {
          assert.equal(chatId, -1005001);
          return { status: joinedUsers.has(Number(userId)) ? 'member' : 'left' };
        },
      },
    },
    { warn() {}, error() {}, info() {} },
    pool,
    '123456:TESTTOKEN',
    { deliveryBotId: null, includeGlobal: true, mainBotUsername: 'MainBot' },
  );
  runtime.bot.botInfo = { id: 123456, is_bot: true, first_name: 'OwnerDeliv', username: 'OwnerDelivBot' };
  runtime.bot.telegram.getChatMember = async () => {
    throw new Error('Bad Request: chat not found');
  };
  runtime.bot.context.telegram = runtime.bot.telegram;
  runtime.bot.context.reply = async (text, extra) => {
    replies.push({ text, extra });
    return { message_id: replies.length };
  };
  runtime.bot.context.editMessageText = async (text, extra) => {
    edited.push({ text, extra });
    return { message_id: 99 };
  };
  runtime.bot.context.answerCbQuery = async () => true;

  const sendStart = (userId, text, updateId) => runtime.bot.handleUpdate({
    update_id: updateId,
    message: {
      message_id: updateId,
      date: 1700000000 + updateId,
      chat: { id: userId, type: 'private' },
      from: { id: userId, is_bot: false, first_name: 'Viewer' },
      text,
      entities: [{ offset: 0, length: 6, type: 'bot_command' }],
    },
  });

  // 1. Unjoined user opening bare /start is blocked
  await sendStart(7777, '/start', 1);
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /Channel Subscription Required/);
  assert.match(replies[0].text, /Owner Mandatory Channel/);

  // 2. Unjoined user opening Owner share link is blocked and no job is queued
  await sendStart(7777, '/start s_owner1', 2);
  assert.equal(replies.length, 2);
  assert.match(replies[1].text, /Channel Subscription Required/);
  assert.equal(queuedJobs.length, 0);

  // 3. Tapping fs_verify before joining keeps user blocked
  await runtime.bot.handleUpdate({
    update_id: 3,
    callback_query: {
      id: 'cb1',
      from: { id: 7777, is_bot: false, first_name: 'Viewer' },
      message: { message_id: 2, chat: { id: 7777, type: 'private' } },
      data: 'fs_verify',
    },
  });
  assert.equal(edited.length, 1);
  assert.match(edited[0].text, /still missing/i);

  // 4. After joining channel, fs_verify passes and /start s_owner1 queues delivery
  joinedUsers.add(7777);
  await runtime.bot.handleUpdate({
    update_id: 4,
    callback_query: {
      id: 'cb2',
      from: { id: 7777, is_bot: false, first_name: 'Viewer' },
      message: { message_id: 2, chat: { id: 7777, type: 'private' } },
      data: 'fs_verify',
    },
  });
  assert.equal(edited.length, 2);
  assert.match(edited[1].text, /verification passed/i);

  await sendStart(7777, '/start s_owner1', 5);
  assert.equal(queuedJobs.length, 1);
  assert.match(replies[2].text, /Delivery queued/);
});

test('Main Bot enforces Owner global Force-Sub for non-admin users while allowing admin and cc:fsub_verify unlock', async () => {
  const joinedUsers = new Set();
  const replies = [];
  const edited = [];

  const pool = {
    async query(sql, params = []) {
      const n = sql.replace(/\s+/g, ' ').trim();
      if (n.includes('INSERT INTO users')) return { rows: [{ is_new_user: false }], rowCount: 1 };
      if (n.includes("FROM app_settings WHERE key = 'force_sub_enabled'")) {
        return { rows: [{ value: true }], rowCount: 1 };
      }
      if (n.includes('FROM force_sub_channels') && n.includes('owner_telegram_id IS NULL')) {
        return {
          rows: [{
            id: 1,
            telegram_chat_id: -1006001,
            title: 'Main Hub Channel',
            username: null,
            join_url: 'https://t.me/+mainHubFsub',
            mode: 'normal',
          }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };

  const mainBot = createMainBot(
    { mainBotToken: '123:main', adminIds: [1], deliveryManager: { list: async () => [] } },
    { warn() {}, error() {}, info() {} },
    pool,
  );
  mainBot.botInfo = { id: 100, is_bot: true, first_name: 'Main', username: 'MainBot' };
  mainBot.telegram.getChatMember = async (chatId, userId) => {
    assert.equal(chatId, -1006001);
    return { status: joinedUsers.has(Number(userId)) ? 'member' : 'left' };
  };
  mainBot.context.telegram = mainBot.telegram;
  mainBot.context.reply = async (text, extra) => {
    replies.push({ text, extra });
    return { message_id: replies.length };
  };
  mainBot.context.editMessageText = async (text, extra) => {
    edited.push({ text, extra });
    return { message_id: 99 };
  };
  mainBot.context.answerCbQuery = async () => true;

  // 1. Non-admin user who hasn't joined is blocked on /start
  await mainBot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      date: 1700000001,
      chat: { id: 8888, type: 'private' },
      from: { id: 8888, is_bot: false, first_name: 'Creator' },
      text: '/start',
      entities: [{ offset: 0, length: 6, type: 'bot_command' }],
    },
  });
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /Channel Subscription Required/);
  assert.equal(replies[0].extra?.reply_markup?.inline_keyboard?.at(-1)?.[0]?.callback_data, 'cc:fsub_verify');

  // 2. Owner admin bypasses Force-Sub
  await mainBot.handleUpdate({
    update_id: 2,
    message: {
      message_id: 2,
      date: 1700000002,
      chat: { id: 1, type: 'private' },
      from: { id: 1, is_bot: false, first_name: 'Owner' },
      text: '/start',
      entities: [{ offset: 0, length: 6, type: 'bot_command' }],
    },
  });
  assert.equal(replies.length, 2);
  assert.doesNotMatch(replies[1].text, /Channel Subscription Required/);

  // 3. After joining, cc:fsub_verify unlocks and /start opens Creator Hub
  joinedUsers.add(8888);
  await mainBot.handleUpdate({
    update_id: 3,
    callback_query: {
      id: 'cb-main-verify',
      from: { id: 8888, is_bot: false, first_name: 'Creator' },
      message: { message_id: 1, chat: { id: 8888, type: 'private' } },
      data: 'cc:fsub_verify',
    },
  });
  assert.equal(edited.length, 1);
  assert.match(edited[0].text, /verification passed/i);

  await mainBot.handleUpdate({
    update_id: 4,
    message: {
      message_id: 4,
      date: 1700000004,
      chat: { id: 8888, type: 'private' },
      from: { id: 8888, is_bot: false, first_name: 'Creator' },
      text: '/start',
      entities: [{ offset: 0, length: 6, type: 'bot_command' }],
    },
  });
  assert.equal(replies.length, 3);
  assert.match(replies[2].text, /Creator Hub/);
});

