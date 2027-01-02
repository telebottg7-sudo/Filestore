import { randomBytes } from 'node:crypto';
import { resolveMiniAppUrl } from './telegram-webapp-auth.js';

const REDIRECT_CODE_PATTERN = /^[A-Za-z0-9_-]{12,64}$/;
const LINK_PREVIEW_UA_PATTERN = /telegrambot|whatsapp|discordbot|twitterbot|facebookexternalhit|facebot|slackbot|linkedinbot|googlebot|bingbot|duckduckbot|yandexbot|applebot|embedly|quora link preview|pinterest|vkshare/i;

const BASE_SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store, no-cache, must-revalidate, private',
  'Pragma': 'no-cache',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow, noarchive',
  'X-Content-Type-Options': 'nosniff',
});

export function generateRedirectCode() {
  return randomBytes(12).toString('base64url');
}

export function isValidRedirectCode(rawCode) {
  return typeof rawCode === 'string' && REDIRECT_CODE_PATTERN.test(rawCode);
}

export function isLinkPreviewCrawler(userAgent) {
  return LINK_PREVIEW_UA_PATTERN.test(String(userAgent ?? ''));
}

function isDisallowedHostname(hostname) {
  const host = String(hostname ?? '').toLowerCase().replace(/\.+$/, '');
  if (
    !host ||
    !host.includes('.') ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === '0.0.0.0' ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('192.168.') ||
    host.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    host.startsWith('100.') && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    host.startsWith('[') ||
    host.includes(':')
  ) {
    return true;
  }
  return false;
}

export function parseSafeRedirectTarget(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;
  if (isDisallowedHostname(parsed.hostname)) return null;
  return parsed.toString();
}

export function buildRedirectProxyUrl(config, code) {
  if (!isValidRedirectCode(code)) return null;
  const base = resolveMiniAppUrl(config);
  if (!base) return null;
  return `${base}/v/${code}`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderSimplePage(title, heading, message) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="robots" content="noindex,nofollow,noarchive" />
  <meta name="referrer" content="no-referrer" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root{color-scheme:dark light}
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#0b1020;color:#e5e7eb}
    .card{max-width:420px;width:100%;padding:24px;border:1px solid rgba(255,255,255,.1);border-radius:14px;background:#121a2f;text-align:center}
    h1{margin:0 0 8px;font-size:19px;font-weight:600}
    p{margin:0;font-size:14px;line-height:1.5;color:#9ca3af}
  </style>
</head>
<body>
  <main class="card">
    <h1>${escapeHtml(heading)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
}

function sendHtml(res, statusCode, html, isHead = false) {
  const buf = Buffer.from(html, 'utf8');
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': String(buf.length),
  });
  res.end(isHead ? undefined : buf);
}

/**
 * Handles GET/HEAD /v/:code verification redirects.
 * - Keeps the underlying shortener URL off the Telegram button and link preview.
 * - Redirects real users directly with 302 + no-store + no-referrer.
 */
export async function handleVerificationRedirect(req, res, state, logger, rawCode) {
  const isHead = req.method === 'HEAD';
  const code = String(rawCode ?? '').trim();

  if (!isValidRedirectCode(code)) {
    return sendHtml(res, 404, renderSimplePage('Invalid Link', 'Verification link not found', 'Return to the bot and open your file link to get a fresh one.'), isHead);
  }

  const pool = state?.pool;
  if (!pool || pool.isMock) {
    return sendHtml(res, 503, renderSimplePage('Unavailable', 'Temporarily unavailable', 'Please try again in a moment.'), isHead);
  }

  let row;
  try {
    const result = await pool.query(
      `SELECT id, short_url, status, (expires_at <= NOW()) AS is_expired
       FROM checkpoint_sessions
       WHERE redirect_code = $1
       LIMIT 1`,
      [code],
    );
    row = result.rows[0] ?? null;
  } catch (error) {
    logger?.warn?.({ error: error.message }, 'Verification redirect lookup failed');
    return sendHtml(res, 503, renderSimplePage('Unavailable', 'Temporarily unavailable', 'Please try again in a moment.'), isHead);
  }

  if (!row) {
    return sendHtml(res, 404, renderSimplePage('Link Not Found', 'Verification link not found', 'Return to the bot and open your file link to get a fresh one.'), isHead);
  }

  if (row.status !== 'pending' || row.is_expired === true) {
    return sendHtml(res, 410, renderSimplePage('Link Expired', 'Link expired or already used', 'Return to the bot and open your file link again to generate a fresh verification link.'), isHead);
  }

  const targetUrl = parseSafeRedirectTarget(row.short_url);
  if (!targetUrl) {
    return sendHtml(res, 404, renderSimplePage('Link Unavailable', 'Verification link unavailable', 'Return to the bot and try again.'), isHead);
  }

  // Prevent link-preview bots (Telegram, WhatsApp, Discord, etc.) and HEAD checks
  // from leaking the destination shortener domain in previews or headers.
  if (isHead || isLinkPreviewCrawler(req.headers?.['user-agent'])) {
    return sendHtml(res, 200, renderSimplePage('Verification', 'Quick Verification', 'Tap this link from the bot to continue verification.'), isHead);
  }

  res.writeHead(302, {
    ...BASE_SECURITY_HEADERS,
    Location: targetUrl,
  });
  res.end();
}
