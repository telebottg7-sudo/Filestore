import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import {
  createMiniAppSessionToken,
  isMiniAppSessionToken,
  resolveMiniAppUrl,
  verifyMiniAppSessionToken,
  verifyTelegramInitData,
} from '../src/web/telegram-webapp-auth.js';
import { buildMainMenuKeyboard, buildPublicMenuKeyboard } from '../src/bot/control-center.js';
import { registerWebTokenUi } from '../src/bot/web-token-ui.js';
import { startHttpServer } from '../src/server.js';

function signTelegramInitData(paramsObj, botToken) {
  const entries = Object.entries(paramsObj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(botToken, 'utf8').digest();
  const hash = createHmac('sha256', secret).update(dataCheckString, 'utf8').digest('hex');
  const search = new URLSearchParams({ ...paramsObj, hash });
  return search.toString();
}

test('verifyTelegramInitData accepts valid signed initData and rejects tampered, stale, or wrong-token payloads', () => {
  const botToken = '123456:ABC-DEF_test_token';
  const nowSec = Math.floor(Date.now() / 1000);
  const validInitData = signTelegramInitData(
    {
      auth_date: String(nowSec),
      query_id: 'AAHdF6IQAAAAAN0XohDhrOrc',
      user: JSON.stringify({ id: 424242, first_name: 'Maya', username: 'maya_dev' }),
    },
    botToken,
  );

  const verified = verifyTelegramInitData(validInitData, botToken, { nowMs: nowSec * 1000 });
  assert.deepEqual(verified, {
    userId: 424242,
    username: 'maya_dev',
    firstName: 'Maya',
    lastName: null,
    authDate: nowSec,
  });

  // Wrong bot token must fail
  assert.equal(verifyTelegramInitData(validInitData, '999999:WRONG_TOKEN', { nowMs: nowSec * 1000 }), null);

  // Tampered user ID must fail
  const tampered = validInitData.replace('424242', '111111');
  assert.equal(verifyTelegramInitData(tampered, botToken, { nowMs: nowSec * 1000 }), null);

  // Missing hash must fail
  assert.equal(verifyTelegramInitData('auth_date=' + nowSec + '&user=%7B%22id%22%3A1%7D', botToken), null);

  // Expired auth_date (>24h) must fail
  const staleInitData = signTelegramInitData(
    {
      auth_date: String(nowSec - 90_000),
      user: JSON.stringify({ id: 424242, first_name: 'Maya' }),
    },
    botToken,
  );
  assert.equal(verifyTelegramInitData(staleInitData, botToken, { nowMs: nowSec * 1000 }), null);
});

test('Mini App session token verifies HMAC, enforces expiry, and derives owner role from adminIds', () => {
  const key = randomBytes(32);
  const nowMs = Date.now();
  const ownerTok = createMiniAppSessionToken({ userId: 1001, username: 'boss', firstName: 'Owner' }, key, { ttlSeconds: 600, nowMs });
  assert.equal(isMiniAppSessionToken(ownerTok), true);

  const ownerAuth = verifyMiniAppSessionToken(ownerTok, key, [1001], { nowMs });
  assert.equal(ownerAuth.userId, 1001);
  assert.equal(ownerAuth.isOwner, true);
  assert.equal(ownerAuth.role, 'owner');
  assert.equal(ownerAuth.authMode, 'telegram_webapp');

  const creatorAuth = verifyMiniAppSessionToken(ownerTok, key, [9999], { nowMs });
  assert.equal(creatorAuth.isOwner, false);
  assert.equal(creatorAuth.role, 'creator');

  // Wrong key or expired token must fail
  assert.equal(verifyMiniAppSessionToken(ownerTok, randomBytes(32), [1001], { nowMs }), null);
  assert.equal(verifyMiniAppSessionToken(ownerTok, key, [1001], { nowMs: nowMs + 700_000 }), null);

  // Tampered payload must fail
  const [prefixAndPayload, sig] = ownerTok.split('.');
  assert.equal(verifyMiniAppSessionToken(`${prefixAndPayload}a.${sig}`, key, [1001], { nowMs }), null);
});

test('resolveMiniAppUrl accepts only HTTPS URLs and getPublicAppUrl auto-detects Render env vars', async () => {
  const { getPublicAppUrl } = await import('../src/config/env-names.js');
  const { loadRuntimeConfig } = await import('../src/config/env.js');

  assert.equal(resolveMiniAppUrl({ appUrl: 'https://panel.example.com/' }), 'https://panel.example.com');
  assert.equal(resolveMiniAppUrl({ appUrl: 'http://panel.example.com' }), null);
  assert.equal(resolveMiniAppUrl({ appUrl: 'javascript:alert(1)' }), null);
  assert.equal(resolveMiniAppUrl({ appUrl: '' }), null);

  assert.equal(getPublicAppUrl({ RENDER_EXTERNAL_URL: 'https://my-bot.onrender.com/' }), 'https://my-bot.onrender.com');
  assert.equal(getPublicAppUrl({ RENDER_EXTERNAL_HOSTNAME: 'my-bot.onrender.com' }), 'https://my-bot.onrender.com');
  assert.equal(getPublicAppUrl({ RAILWAY_PUBLIC_DOMAIN: 'my-bot.up.railway.app' }), 'https://my-bot.up.railway.app');
  assert.equal(getPublicAppUrl({ APP_URL: 'https://custom.example.com', RENDER_EXTERNAL_URL: 'https://my-bot.onrender.com' }), 'https://custom.example.com');

  const cfg = loadRuntimeConfig({ RENDER_EXTERNAL_URL: 'https://my-bot.onrender.com' });
  assert.equal(cfg.appUrl, 'https://my-bot.onrender.com');
  assert.equal(resolveMiniAppUrl(cfg), 'https://my-bot.onrender.com');
});

test('Main/Public menus and /token view expose Open Mini App web_app button when HTTPS URL is configured', async () => {
  const url = 'https://panel.example.com';
  const ownerKb = buildMainMenuKeyboard(url).inline_keyboard.flat();
  const publicKb = buildPublicMenuKeyboard(url).inline_keyboard.flat();
  assert.ok(ownerKb.some((b) => b.web_app?.url === url));
  assert.ok(publicKb.some((b) => b.web_app?.url === url));
  assert.ok(!buildMainMenuKeyboard().inline_keyboard.flat().some((b) => b.web_app));
  assert.ok(!buildPublicMenuKeyboard().inline_keyboard.flat().some((b) => b.web_app));

  const commands = new Map();
  const bot = {
    command(names, handler) {
      for (const n of (Array.isArray(names) ? names : [names])) commands.set(n, handler);
    },
    action() {},
  };
  const pool = {
    query: async (sql) => {
      if (sql.includes('FROM web_access_tokens')) return { rows: [], rowCount: 0 };
      if (sql.includes('INSERT INTO web_access_tokens')) {
        return { rows: [{ telegram_user_id: 500, token_prefix: 'fs_1234567', created_at: new Date(), rotated_at: new Date(), is_new: true }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  registerWebTokenUi(bot, { appUrl: url }, { error() {} }, pool);
  let replyMarkup = null;
  await commands.get('token')({
    from: { id: 500, first_name: 'Sam' },
    reply: async (_text, extra) => { replyMarkup = extra.reply_markup; },
  });
  const btns = replyMarkup.inline_keyboard.flat();
  assert.ok(btns.some((b) => b.text === '📱 Open Mini App' && b.web_app?.url === url));
  assert.ok(btns.some((b) => b.text === '🌐 Open in Browser' && b.url === url));
});

test('POST /api/panel/auth/telegram verifies initData and returns bearer session accepted on protected routes', async () => {
  const botToken = '777888:MINI_APP_TEST_TOKEN';
  const encKey = randomBytes(32).toString('base64');
  const nowSec = Math.floor(Date.now() / 1000);
  const initData = signTelegramInitData(
    {
      auth_date: String(nowSec),
      user: JSON.stringify({ id: 2222, first_name: 'Zara', username: 'zara_t' }),
    },
    botToken,
  );
  const pool = {
    isMock: false,
    query: async (sql) => {
      if (sql.includes('INSERT INTO users')) return { rows: [], rowCount: 1 };
      if (sql.includes('FROM user_creator_settings')) return { rows: [{ checkpoint_enabled: false }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  const server = await startHttpServer({
    port: 0,
    nodeEnv: 'test',
    database: 'connected',
    telegram: 'connected',
    delivery: 'connected',
    botUsername: 'FileStoreTestBot',
    pool,
    config: {
      adminIds: [1],
      mainBotToken: botToken,
      tokenEncryptionKey: encKey,
      appUrl: 'https://panel.example.com',
    },
  }, { info() {}, warn() {}, error() {} });

  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const meta = await (await fetch(`${base}/api/panel/meta`)).json();
    assert.equal(meta.miniAppEnabled, true);

    const bad = await fetch(`${base}/api/panel/auth/telegram`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData: initData.replace('2222', '1') }),
    });
    assert.equal(bad.status, 401);

    const ok = await fetch(`${base}/api/panel/auth/telegram`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initData }),
    });
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.authenticated, true);
    assert.equal(data.authMode, 'telegram_webapp');
    assert.equal(data.user.userId, 2222);
    assert.equal(data.user.role, 'creator');
    assert.ok(isMiniAppSessionToken(data.token));

    // Protected route accepts the Mini App session token without needing a browser /token
    const shortRes = await fetch(`${base}/api/panel/shorteners`, {
      headers: { Authorization: `Bearer ${data.token}` },
    });
    assert.equal(shortRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
