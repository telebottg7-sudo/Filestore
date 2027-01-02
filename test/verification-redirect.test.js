import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateRedirectCode,
  isValidRedirectCode,
  parseSafeRedirectTarget,
  buildRedirectProxyUrl,
  handleVerificationRedirect,
} from '../src/web/verification-redirect.js';
import { createCheckpointChallenge } from '../src/access/checkpoint-engine.js';
import { encryptBotToken } from '../src/security/token-encryption.js';
import { handleShortenerRoutes } from '../src/web/routes/shortener-routes.js';
import { getRedirectProxyEnabled, setRedirectProxyEnabled } from '../src/access/access-manager.js';

function mockRes() {
  const res = {
    statusCode: 0,
    headers: {},
    body: '',
    writeHead(status, headers = {}) {
      res.statusCode = status;
      res.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    },
    end(chunk) {
      if (chunk !== undefined) res.body += String(chunk);
    },
  };
  return res;
}

test('generateRedirectCode creates opaque URL-safe codes accepted by isValidRedirectCode', () => {
  const c1 = generateRedirectCode();
  const c2 = generateRedirectCode();
  assert.notEqual(c1, c2);
  assert.equal(isValidRedirectCode(c1), true);
  assert.equal(isValidRedirectCode('short'), false);
  assert.equal(isValidRedirectCode('../etc/passwd'), false);
  assert.equal(isValidRedirectCode('abc/def123456789'), false);
});

test('parseSafeRedirectTarget allows public HTTP/HTTPS and blocks unsafe or internal URLs', () => {
  assert.equal(parseSafeRedirectTarget('https://gplinks.co/abc123'), 'https://gplinks.co/abc123');
  assert.equal(parseSafeRedirectTarget('http://shrinkme.io/xyz'), 'http://shrinkme.io/xyz');
  assert.equal(parseSafeRedirectTarget('javascript:alert(1)'), null);
  assert.equal(parseSafeRedirectTarget('data:text/html,hi'), null);
  assert.equal(parseSafeRedirectTarget('https://user:pass@example.com/a'), null);
  assert.equal(parseSafeRedirectTarget('http://127.0.0.1:3000/secret'), null);
  assert.equal(parseSafeRedirectTarget('http://localhost/admin'), null);
  assert.equal(parseSafeRedirectTarget('http://169.254.169.254/latest/meta-data/'), null);
  assert.equal(parseSafeRedirectTarget('http://10.0.0.1/internal'), null);
  assert.equal(parseSafeRedirectTarget('http://192.168.1.1/router'), null);
  assert.equal(parseSafeRedirectTarget('http://172.16.0.5/app'), null);
  assert.equal(parseSafeRedirectTarget('http://100.64.0.1/cgnat'), null);
  assert.equal(parseSafeRedirectTarget('http://[::1]/loopback'), null);
});

test('buildRedirectProxyUrl only returns HTTPS proxy URLs on configured domain', () => {
  const code = generateRedirectCode();
  assert.equal(buildRedirectProxyUrl({ appUrl: 'https://panel.example.com/' }, code), `https://panel.example.com/v/${code}`);
  assert.equal(buildRedirectProxyUrl({ appUrl: 'http://panel.example.com' }, code), null);
  assert.equal(buildRedirectProxyUrl({ appUrl: '' }, code), null);
});

test('handleVerificationRedirect redirects real users, masks previews/HEAD, and rejects expired or invalid codes', async () => {
  const code = generateRedirectCode();
  const pool = {
    isMock: false,
    async query(sql, params) {
      assert.match(sql, /FROM checkpoint_sessions/);
      if (params[0] === code) {
        return { rows: [{ id: 1, short_url: 'https://gplinks.co/secret123', status: 'pending', is_expired: false }] };
      }
      if (params[0] === 'expired_code_12345') {
        return { rows: [{ id: 2, short_url: 'https://gplinks.co/old', status: 'expired', is_expired: true }] };
      }
      return { rows: [] };
    },
  };

  // Normal browser GET -> 302 with Location and anti-cache/referrer headers
  const resGet = mockRes();
  await handleVerificationRedirect(
    { method: 'GET', headers: { 'user-agent': 'Mozilla/5.0 Chrome/125.0' } },
    resGet,
    { pool },
    null,
    code,
  );
  assert.equal(resGet.statusCode, 302);
  assert.equal(resGet.headers.location, 'https://gplinks.co/secret123');
  assert.equal(resGet.headers['referrer-policy'], 'no-referrer');
  assert.match(resGet.headers['cache-control'], /no-store/);
  assert.match(resGet.headers['x-robots-tag'], /noindex/);

  // Telegram preview crawler -> 200 generic page, never leaks destination URL
  const resBot = mockRes();
  await handleVerificationRedirect(
    { method: 'GET', headers: { 'user-agent': 'TelegramBot (like TwitterBot)' } },
    resBot,
    { pool },
    null,
    code,
  );
  assert.equal(resBot.statusCode, 200);
  assert.equal(resBot.headers.location, undefined);
  assert.equal(resBot.body.includes('gplinks.co'), false);

  // HEAD request -> 200 without Location header
  const resHead = mockRes();
  await handleVerificationRedirect(
    { method: 'HEAD', headers: { 'user-agent': 'curl/8.0' } },
    resHead,
    { pool },
    null,
    code,
  );
  assert.equal(resHead.statusCode, 200);
  assert.equal(resHead.headers.location, undefined);

  // Expired -> 410
  const resExp = mockRes();
  await handleVerificationRedirect(
    { method: 'GET', headers: { 'user-agent': 'Mozilla/5.0' } },
    resExp,
    { pool },
    null,
    'expired_code_12345',
  );
  assert.equal(resExp.statusCode, 410);
  assert.equal(resExp.headers.location, undefined);

  // Malformed code -> 404
  const resBad = mockRes();
  await handleVerificationRedirect(
    { method: 'GET', headers: {} },
    resBad,
    { pool },
    null,
    'bad',
  );
  assert.equal(resBad.statusCode, 404);
});

test('createCheckpointChallenge stores redirect_code + short_url and returns masked verifyUrl when enabled', async () => {
  const tokenEncryptionKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const encrypted = encryptBotToken('my_api_key_123', tokenEncryptionKey);
  let savedRedirect = null;
  const pool = {
    async query(sql, params) {
      if (sql.includes('INSERT INTO checkpoint_sessions')) {
        return { rows: [{ id: 99, provider_id: 7, expires_at: new Date(Date.now() + 60_000) }] };
      }
      if (sql.includes('SET redirect_code = $2, short_url = $3')) {
        savedRedirect = { id: params[0], code: params[1], shortUrl: params[2] };
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    },
  };
  const provider = {
    id: 7,
    name: 'TestShort',
    base_url: 'https://short.example.com',
    api_endpoint: 'https://short.example.com/api',
    api_key_ciphertext: encrypted,
    api_key_param: 'api',
    target_url_param: 'url',
    response_url_path: 'shortenedUrl',
    response_format: 'json',
    checkpoint_minutes: 1440,
    verification_mode: 'callback',
  };
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({ status: 'success', shortenedUrl: 'https://short.example.com/abc999' });
    },
  });

  const challenge = await createCheckpointChallenge(
    pool,
    { tokenEncryptionKey, appUrl: 'https://mybot.onrender.com' },
    555,
    provider,
    '@MyDeliveryBot',
    fakeFetch,
    { useRedirectProxy: true },
  );

  assert.equal(challenge.shortUrl, 'https://short.example.com/abc999');
  assert.ok(savedRedirect);
  assert.equal(savedRedirect.id, 99);
  assert.equal(savedRedirect.shortUrl, 'https://short.example.com/abc999');
  assert.equal(challenge.verifyUrl, `https://mybot.onrender.com/v/${savedRedirect.code}`);
  assert.equal(challenge.verifyUrl.includes('short.example.com'), false);
});

test('redirect proxy toggle helpers and shortener routes enforce HTTPS domain requirement', async () => {
  const store = new Map();
  const pool = {
    async query(sql, params) {
      if (sql.includes("key = 'checkpoint_redirect_proxy_enabled'") && sql.startsWith('SELECT')) {
        return store.has('global') ? { rowCount: 1, rows: [{ value: store.get('global') }] } : { rowCount: 0, rows: [] };
      }
      if (sql.includes("VALUES ('checkpoint_redirect_proxy_enabled'")) {
        store.set('global', params[0] === 'true');
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('INSERT INTO users')) return { rowCount: 1, rows: [] };
      if (sql.includes('SELECT redirect_proxy_enabled FROM user_creator_settings')) {
        const key = `c:${params[0]}`;
        return store.has(key) ? { rowCount: 1, rows: [{ redirect_proxy_enabled: store.get(key) }] } : { rowCount: 0, rows: [] };
      }
      if (sql.includes('INSERT INTO user_creator_settings (user_telegram_id, redirect_proxy_enabled)')) {
        store.set(`c:${params[0]}`, params[1]);
        return { rowCount: 1, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    },
  };

  assert.equal(await getRedirectProxyEnabled(pool, null), false);
  await setRedirectProxyEnabled(pool, null, true, 1);
  assert.equal(await getRedirectProxyEnabled(pool, null), true);

  assert.equal(await getRedirectProxyEnabled(pool, 42), false);
  await setRedirectProxyEnabled(pool, 42, true, 42);
  assert.equal(await getRedirectProxyEnabled(pool, 42), true);

  let sent = null;
  const sendJson = (_res, code, data) => { sent = { code, data }; };
  const readJsonBody = async () => ({ enabled: true });

  // Blocked without HTTPS APP_URL
  await handleShortenerRoutes({
    req: {},
    res: {},
    method: 'POST',
    pathname: '/api/panel/shorteners/redirect-proxy',
    auth: { isOwner: true, userId: 1 },
    ownerScope: null,
    pool,
    config: { appUrl: '' },
    sendJson,
    readJsonBody,
    getRedirectProxyEnabled,
    setRedirectProxyEnabled,
    resolveMiniAppUrl: (cfg) => (cfg.appUrl && cfg.appUrl.startsWith('https://') ? cfg.appUrl : null),
  });
  assert.equal(sent.code, 400);

  // Allowed with HTTPS APP_URL
  await handleShortenerRoutes({
    req: {},
    res: {},
    method: 'POST',
    pathname: '/api/panel/shorteners/redirect-proxy',
    auth: { isOwner: true, userId: 1 },
    ownerScope: null,
    pool,
    config: { appUrl: 'https://mybot.onrender.com' },
    sendJson,
    readJsonBody,
    getRedirectProxyEnabled,
    setRedirectProxyEnabled,
    resolveMiniAppUrl: (cfg) => (cfg.appUrl && cfg.appUrl.startsWith('https://') ? cfg.appUrl : null),
  });
  assert.equal(sent.code, 200);
  assert.equal(sent.data.redirectProxyEnabled, true);
  assert.equal(sent.data.redirectProxyBaseUrl, 'https://mybot.onrender.com');
});
