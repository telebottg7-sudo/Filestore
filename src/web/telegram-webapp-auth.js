import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isAdmin } from '../bot/admin-guard.js';
import { getPublicAppUrl } from '../config/env-names.js';

export const MINI_APP_TOKEN_PREFIX = 'tma_';
const DEFAULT_INIT_DATA_MAX_AGE_SECONDS = 86_400; // 24 hours
const DEFAULT_SESSION_TTL_SECONDS = 43_200; // 12 hours
const MAX_CLOCK_SKEW_SECONDS = 300; // 5 minutes
const EPHEMERAL_FALLBACK_KEY = randomBytes(32);

export function resolveMiniAppSigningKey(config) {
  const configured = String(config?.tokenEncryptionKey ?? '').trim();
  if (configured) {
    return createHmac('sha256', 'filestore-miniapp-session-v1')
      .update(configured, 'utf8')
      .digest();
  }
  return EPHEMERAL_FALLBACK_KEY;
}

export function resolveMiniAppUrl(config) {
  const hasExplicit = Boolean(config && Object.prototype.hasOwnProperty.call(config, 'appUrl'));
  const raw = hasExplicit ? String(config.appUrl ?? '').trim() : getPublicAppUrl(process.env);
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === 'https:') {
      return parsed.toString().replace(/\/$/, '');
    }
  } catch {}
  return null;
}

/**
 * Verifies Telegram Mini App `window.Telegram.WebApp.initData` using Telegram's
 * documented HMAC-SHA256 verification scheme:
 *   secret_key = HMAC-SHA256("WebAppData", botToken)
 *   expected   = HMAC-SHA256(secret_key, sorted key=value lines excluding hash)
 */
export function verifyTelegramInitData(
  initData,
  botToken,
  { maxAgeSeconds = DEFAULT_INIT_DATA_MAX_AGE_SECONDS, nowMs = Date.now() } = {},
) {
  const raw = String(initData ?? '').trim();
  const token = String(botToken ?? '').trim();
  if (!raw || raw.length > 8192 || !token) return null;

  let params;
  try {
    params = new URLSearchParams(raw);
  } catch {
    return null;
  }

  const receivedHash = params.get('hash');
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return null;

  const entries = [];
  for (const [key, value] of params.entries()) {
    if (key === 'hash') continue;
    entries.push([key, value]);
  }
  if (entries.length === 0) return null;

  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = entries.map(([k, v]) => `${k}=${v}`).join('\n');

  const secretKey = createHmac('sha256', 'WebAppData').update(token, 'utf8').digest();
  const expectedHex = createHmac('sha256', secretKey).update(dataCheckString, 'utf8').digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const receivedBuf = Buffer.from(receivedHash.toLowerCase(), 'hex');
  if (expectedBuf.length !== receivedBuf.length || !timingSafeEqual(expectedBuf, receivedBuf)) {
    return null;
  }

  const authDate = Number(params.get('auth_date'));
  const nowSec = Math.floor(nowMs / 1000);
  if (
    !Number.isInteger(authDate) ||
    authDate <= 0 ||
    authDate > nowSec + MAX_CLOCK_SKEW_SECONDS ||
    nowSec - authDate > maxAgeSeconds
  ) {
    return null;
  }

  const rawUser = params.get('user');
  if (!rawUser) return null;
  let user;
  try {
    user = JSON.parse(rawUser);
  } catch {
    return null;
  }

  const userId = Number(user?.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) return null;

  return {
    userId,
    username: typeof user.username === 'string' && user.username.trim() ? user.username.trim().slice(0, 64) : null,
    firstName: typeof user.first_name === 'string' && user.first_name.trim() ? user.first_name.trim().slice(0, 128) : null,
    lastName: typeof user.last_name === 'string' && user.last_name.trim() ? user.last_name.trim().slice(0, 128) : null,
    authDate,
  };
}

export function createMiniAppSessionToken(
  user,
  signingKey,
  { ttlSeconds = DEFAULT_SESSION_TTL_SECONDS, nowMs = Date.now() } = {},
) {
  const userId = Number(user?.userId ?? user?.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error('Invalid Telegram user ID for Mini App session.');
  }
  const nowSec = Math.floor(nowMs / 1000);
  const payload = {
    uid: userId,
    un: user?.username ? String(user.username).slice(0, 64) : null,
    fn: user?.firstName ? String(user.firstName).slice(0, 128) : null,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', signingKey).update(encoded, 'utf8').digest('base64url');
  return `${MINI_APP_TOKEN_PREFIX}${encoded}.${sig}`;
}

export function isMiniAppSessionToken(rawToken) {
  return typeof rawToken === 'string' && rawToken.startsWith(MINI_APP_TOKEN_PREFIX);
}

export function verifyMiniAppSessionToken(rawToken, signingKey, adminIds = [], { nowMs = Date.now() } = {}) {
  if (!isMiniAppSessionToken(rawToken)) return null;
  const body = rawToken.slice(MINI_APP_TOKEN_PREFIX.length);
  const dot = body.indexOf('.');
  if (dot <= 0 || dot !== body.lastIndexOf('.')) return null;

  const encoded = body.slice(0, dot);
  const receivedSig = body.slice(dot + 1);
  if (!encoded || !receivedSig) return null;

  const expectedSig = createHmac('sha256', signingKey).update(encoded, 'utf8').digest('base64url');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  const receivedBuf = Buffer.from(receivedSig, 'utf8');
  if (expectedBuf.length !== receivedBuf.length || !timingSafeEqual(expectedBuf, receivedBuf)) {
    return null;
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  const userId = Number(payload?.uid);
  const exp = Number(payload?.exp);
  const nowSec = Math.floor(nowMs / 1000);
  if (!Number.isSafeInteger(userId) || userId <= 0 || !Number.isInteger(exp) || exp <= nowSec) {
    return null;
  }

  const isOwner = Array.isArray(adminIds) && adminIds.length > 0 && isAdmin(userId, adminIds);
  return {
    userId,
    username: typeof payload.un === 'string' ? payload.un : null,
    firstName: typeof payload.fn === 'string' ? payload.fn : null,
    isOwner,
    role: isOwner ? 'owner' : 'creator',
    authMode: 'telegram_webapp',
    tokenPrefix: 'Mini App',
    createdAt: null,
    rotatedAt: null,
    lastUsedAt: null,
  };
}
