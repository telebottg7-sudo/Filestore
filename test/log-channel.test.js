import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clearLogChannelCache,
  clearLogChannelSettings,
  emitPaymentLog,
  formatBotLogMessage,
  getLogChannelSettings,
  postBotLog,
  readLogChannelInput,
  saveLogChannelSettings,
  setLogChannelEnabled,
  validateLogChannel,
} from '../src/bot/log-channel.js';
import { registerLogChannelCommands } from '../src/bot/log-channel-commands.js';
import { OWNER_MENU_CATEGORIES } from '../src/bot/control-center.js';

const CHANNEL_ID = '-1009876543210';

function createMemoryPool() {
  const store = new Map();
  return {
    query: async (sql, args = []) => {
      if (sql.startsWith('SELECT value FROM app_settings')) {
        const val = store.get(args[0]);
        return { rows: val ? [{ value: val }] : [], rowCount: val ? 1 : 0 };
      }
      if (sql.startsWith('INSERT INTO app_settings')) {
        store.set(args[0], JSON.parse(args[1]));
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('DELETE FROM app_settings')) {
        store.delete(args[0]);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

test('Control Center Tools & Settings exposes Log Channel button', () => {
  const flat = OWNER_MENU_CATEGORIES.tools.rows.flat();
  assert.ok(flat.some((btn) => btn.callback_data === 'log:menu' && /Log Channel/i.test(btn.text)));
});

test('readLogChannelInput accepts numeric IDs and forwarded channel posts and rejects public usernames', () => {
  assert.equal(readLogChannelInput({ text: CHANNEL_ID }), CHANNEL_ID);
  assert.equal(readLogChannelInput({ forward_origin: { type: 'channel', chat: { type: 'channel', id: Number(CHANNEL_ID) } } }), CHANNEL_ID);
  assert.equal(readLogChannelInput({ forward_from_chat: { type: 'channel', id: Number(CHANNEL_ID) } }), CHANNEL_ID);
  assert.equal(readLogChannelInput({ text: '@publiclog' }), null);
  assert.equal(readLogChannelInput({ text: '12345' }), null);
});

test('validateLogChannel enforces private channel, bot posting permission, and owner admin status', async () => {
  const telegram = {
    getChat: async () => ({ type: 'channel', title: 'FileStore Logs' }),
    getMe: async () => ({ id: 99 }),
    getChatMember: async (_, userId) => userId === 99
      ? { status: 'administrator', can_post_messages: true }
      : { status: 'creator' },
  };
  assert.deepEqual(await validateLogChannel(telegram, CHANNEL_ID, 42), {
    chatId: CHANNEL_ID,
    title: 'FileStore Logs',
  });
  await assert.rejects(
    validateLogChannel({ ...telegram, getChat: async () => ({ type: 'channel', username: 'pub' }) }, CHANNEL_ID, 42),
    /private Telegram channel/,
  );
  await assert.rejects(
    validateLogChannel({ ...telegram, getChatMember: async () => ({ status: 'member' }) }, CHANNEL_ID, 42),
    /permission to post/,
  );
  await assert.rejects(
    validateLogChannel({
      ...telegram,
      getChatMember: async (_, userId) => userId === 99
        ? { status: 'administrator', can_post_messages: true }
        : { status: 'member' },
    }, CHANNEL_ID, 42),
    /administrator of the log channel/,
  );
});

test('log channel settings persist, toggle, clear, and post safely escaped events', async () => {
  const pool = createMemoryPool();
  clearLogChannelCache(pool);
  assert.deepEqual(await getLogChannelSettings(pool), { chatId: null, enabled: false, title: null });

  const sent = [];
  const telegram = {
    sendMessage: async (chatId, text, extra) => { sent.push({ chatId, text, extra }); },
  };
  // Disabled/unset silently no-ops
  assert.equal(await postBotLog(telegram, pool, { type: 'user_joined', user: { id: 1 } }), false);
  assert.equal(sent.length, 0);

  await saveLogChannelSettings(pool, { chatId: CHANNEL_ID, title: 'My Logs', enabled: true }, 42);
  const loaded = await getLogChannelSettings(pool);
  assert.deepEqual(loaded, { chatId: CHANNEL_ID, enabled: true, title: 'My Logs' });

  // New user join escapes HTML and redacts any accidental token/DSN strings
  const postedUser = await postBotLog(telegram, pool, {
    type: 'user_joined',
    source: 'delivery_bot',
    botUsername: 'my_delivery_bot',
    user: { id: 777, first_name: '<b>Eve</b>', username: 'eve_user' },
  });
  assert.equal(postedUser, true);
  assert.match(sent.at(-1).text, /New User Joined/);
  assert.match(sent.at(-1).text, /&lt;b&gt;Eve&lt;\/b&gt;/);
  assert.doesNotMatch(sent.at(-1).text, /<b>Eve<\/b>/);
  assert.match(sent.at(-1).text, /@my_delivery_bot/);

  // Purchase event logs premium, fee, creator credit, and skips duplicates
  await emitPaymentLog(telegram, pool, {
    applied: true,
    userId: 555,
    transactionId: 12,
    type: 'premium',
    plan: 'VIP <Pro>',
    days: 30,
    ownerTelegramId: 888,
    paymentSummary: { method: 'fampay', amountMinor: 10000, currency: 'INR', planName: 'VIP <Pro>' },
    creatorCredit: { creatorId: 888, amountMinor: 9000, feeAmountMinor: 1000, feePercent: 10, currency: 'INR' },
  });
  assert.match(sent.at(-1).text, /Creator Premium Purchased/);
  assert.match(sent.at(-1).text, /VIP &lt;Pro&gt;/);
  assert.match(sent.at(-1).text, /Platform Fee \(10%\)/);

  const countBeforeDup = sent.length;
  await emitPaymentLog(telegram, pool, { applied: true, alreadyApplied: true, type: 'premium' });
  assert.equal(sent.length, countBeforeDup);

  // Redacts accidental bot tokens or postgres URLs in generic/reason fields
  const sanitized = formatBotLogMessage({
    type: 'withdrawal_rejected',
    withdrawalId: 4,
    userId: 123,
    amountMinor: 5000,
    currency: 'INR',
    reason: 'bad postgresql://u:secret@db.host/prod token 123456789:abcdefghijklmnopqrstuv',
  });
  assert.doesNotMatch(sanitized, /secret|db\.host|abcdefghijklmnopqrstuv/);
  assert.match(sanitized, /\[REDACTED_URL\]/);
  assert.match(sanitized, /\[REDACTED_TOKEN\]/);

  // Pause stops posting
  await setLogChannelEnabled(pool, false, 42);
  assert.equal(await postBotLog(telegram, pool, { type: 'user_joined', user: { id: 2 } }), false);

  // Clear removes setting
  await clearLogChannelSettings(pool);
  assert.deepEqual(await getLogChannelSettings(pool), { chatId: null, enabled: false, title: null });
});

test('log channel Telegram commands enforce owner-only private chat and handle setup/test/toggle/clear', async () => {
  const pool = createMemoryPool();
  const actions = new Map();
  const commands = new Map();
  const handlers = new Map();
  const bot = {
    action: (p, fn) => actions.set(p, fn),
    command: (p, fn) => { for (const k of [].concat(p)) commands.set(k, fn); },
    on: (p, fn) => handlers.set(p, fn),
  };
  registerLogChannelCommands(bot, { adminIds: [42] }, pool);

  const sent = [];
  const replies = [];
  let alert = false;
  const telegram = {
    getChat: async () => ({ type: 'channel', title: 'Private Logs' }),
    getMe: async () => ({ id: 99 }),
    getChatMember: async (_, userId) => userId === 99
      ? { status: 'administrator', can_post_messages: true }
      : { status: 'creator' },
    sendMessage: async (chatId, text) => { sent.push({ chatId, text }); },
  };
  const ctx = {
    chat: { type: 'private' },
    from: { id: 42 },
    telegram,
    reply: async (text) => { replies.push(text); },
    answerCbQuery: async (_text, opts) => { if (opts?.show_alert) alert = true; },
  };

  // Non-owner rejected
  await actions.get('log:set')({ ...ctx, from: { id: 7 }, callbackQuery: {} });
  assert.equal(alert, true);
  assert.equal((await getLogChannelSettings(pool)).chatId, null);

  // Group chat rejected
  await commands.get('logchannel')({ ...ctx, chat: { type: 'group' } });
  assert.match(replies.at(-1), /private chat/);

  // Owner configures via forwarded channel post
  await actions.get('log:set')(ctx);
  await handlers.get('message')(
    { ...ctx, message: { forward_origin: { type: 'channel', chat: { type: 'channel', id: Number(CHANNEL_ID) } } } },
    async () => { throw new Error('prompt not consumed'); },
  );
  assert.equal((await getLogChannelSettings(pool)).chatId, CHANNEL_ID);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Log Channel Verified/);

  // Test log
  await actions.get('log:test')(ctx);
  assert.equal(sent.length, 2);

  // Toggle pause/resume
  await actions.get('log:toggle')(ctx);
  assert.equal((await getLogChannelSettings(pool)).enabled, false);
  await actions.get('log:toggle')(ctx);
  assert.equal((await getLogChannelSettings(pool)).enabled, true);

  // Clear
  await actions.get('log:clear')(ctx);
  assert.equal((await getLogChannelSettings(pool)).chatId, null);
});
