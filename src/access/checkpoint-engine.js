import { createHash, randomBytes } from 'node:crypto';
import { assertPublicHttpsUrl, decryptShortenerApiKey, getShortenerProviderById } from './shortener-repository.js';
import { buildRedirectProxyUrl, generateRedirectCode, parseSafeRedirectTarget } from '../web/verification-redirect.js';

export const DEFAULT_MIN_VERIFY_SECONDS = 15;
export const DEFAULT_SESSION_TTL_MINUTES = 30;
const MAX_REDIRECT_HOPS = 3;

function normalizeMinVerifySeconds(value) {
  if (value === undefined || value === null) return DEFAULT_MIN_VERIFY_SECONDS;
  const num = Number(value);
  if (!Number.isFinite(num)) return DEFAULT_MIN_VERIFY_SECONDS;
  return Math.max(5, Math.min(300, Math.round(num)));
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function validHttpsUrl(value) {
  const url = new URL(value);
  assertPublicHttpsUrl(url);
  return url.toString();
}

function getNestedValue(obj, path) {
  if (!obj || typeof obj !== 'object' || !path) return undefined;
  let current = obj;
  for (const part of String(path).split('.')) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function parseReturnedHttpUrl(candidate) {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.toString();
    return null;
  } catch {
    return null;
  }
}

export function extractShortenedUrl(responseText, provider = {}) {
  const body = String(responseText ?? '').trim();
  if (!body) throw new Error('Shortener API returned an empty response.');

  if (provider.response_format === 'text') {
    const firstLine = body.split(/\r?\n/)[0]?.trim() ?? '';
    const url = parseReturnedHttpUrl(firstLine);
    if (!url) throw new Error('Shortener text response did not contain a valid URL.');
    return url;
  }

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    const plain = parseReturnedHttpUrl(body.split(/\r?\n/)[0]?.trim() ?? '');
    if (plain) return plain;
    throw new Error('Shortener API returned non-JSON response: ' + body.slice(0, 120));
  }

  if (parsed && typeof parsed === 'object') {
    if (String(parsed.status ?? '').toLowerCase() === 'error') {
      const msg = Array.isArray(parsed.message) ? parsed.message.join(', ') : (parsed.message || parsed.error || 'Unknown shortener error');
      throw new Error(String(msg).slice(0, 200));
    }

    const candidatePaths = [
      provider.response_url_path,
      'shortenedUrl',
      'shorturl',
      'short_url',
      'url',
      'link',
      'data.shortenedUrl',
      'data.shorturl',
      'data.url',
      'data.link',
    ].filter(Boolean);

    for (const path of candidatePaths) {
      const val = getNestedValue(parsed, path);
      const url = parseReturnedHttpUrl(val);
      if (url) return url;
    }

    if (parsed.message) {
      const msg = Array.isArray(parsed.message) ? parsed.message.join(', ') : parsed.message;
      throw new Error('Shortener API rejected request: ' + String(msg).slice(0, 180));
    }
  }

  throw new Error('Shortener response missing shortened URL field.');
}

export async function getCheckpointRequirement(pool, userId, ownerId = null) {
  let providers;
  let state;
  if (ownerId !== null && ownerId !== undefined) {
    providers = await pool.query(
      `SELECT id, name, base_url, api_endpoint, api_key_ciphertext, api_key_param, target_url_param,
              response_url_path, response_format, checkpoint_minutes, priority, verification_mode
       FROM shortener_providers WHERE is_enabled = TRUE AND owner_telegram_id = $1 ORDER BY priority ASC, id ASC`,
      [Number(ownerId)],
    );
    if (!providers.rowCount) return { required: false, reason: 'no_active_providers' };
    state = await pool.query(
      'SELECT last_provider_id, checkpoint_expires_at FROM creator_checkpoint_states WHERE user_telegram_id = $1 AND owner_telegram_id = $2',
      [userId, Number(ownerId)],
    );
  } else {
    providers = await pool.query(
      `SELECT id, name, base_url, api_endpoint, api_key_ciphertext, api_key_param, target_url_param,
              response_url_path, response_format, checkpoint_minutes, priority, verification_mode
       FROM shortener_providers WHERE is_enabled = TRUE AND owner_telegram_id IS NULL ORDER BY priority ASC, id ASC`,
    );
    if (!providers.rowCount) return { required: false, reason: 'no_active_providers' };
    state = await pool.query(
      'SELECT last_provider_id, checkpoint_expires_at FROM user_checkpoint_state WHERE user_telegram_id = $1',
      [userId],
    );
  }

  if (state.rowCount && state.rows[0].checkpoint_expires_at && new Date(state.rows[0].checkpoint_expires_at) > new Date()) {
    return { required: false, reason: 'checkpoint_active', expiresAt: state.rows[0].checkpoint_expires_at };
  }

  // Rotate only across configured providers; an unverified provider must not
  // block other providers that are ready to serve checkpoint links.
  const eligible = providers.rows.filter((provider) =>
    provider.verification_mode === 'callback' || provider.verification_mode === 'provider_api',
  );
  if (!eligible.length) {
    const first = providers.rows[0];
    return {
      required: true,
      blocked: true,
      reason: 'provider_verification_not_supported',
      provider: first ? { id: first.id, name: first.name } : null,
      candidates: [],
      step: 0,
      total: 0,
    };
  }

  let nextIndex = 0;
  const lastId = state.rows[0]?.last_provider_id;
  if (lastId !== null && lastId !== undefined) {
    const index = eligible.findIndex((provider) => Number(provider.id) === Number(lastId));
    if (index >= 0) nextIndex = (index + 1) % eligible.length;
  }
  const orderedCandidates = [
    ...eligible.slice(nextIndex),
    ...eligible.slice(0, nextIndex),
  ];
  return {
    required: true,
    provider: orderedCandidates[0],
    candidates: orderedCandidates,
    step: nextIndex + 1,
    total: eligible.length,
  };
}
export async function createCheckpointSession(pool, userId, providerId, destinationUrl, customToken = null, options = {}) {
  const destination = validHttpsUrl(destinationUrl);
  const token = customToken ?? randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  const ttlMinutes = Number.isFinite(Number(options.ttlMinutes))
    ? Math.max(5, Math.min(60, Math.round(Number(options.ttlMinutes))))
    : DEFAULT_SESSION_TTL_MINUTES;

  if (options.expirePrevious === true) {
    if (options.ownerId !== null && options.ownerId !== undefined) {
      await pool.query(
        `UPDATE checkpoint_sessions s
         SET status = 'expired'
         FROM shortener_providers p
         WHERE s.provider_id = p.id
           AND s.user_telegram_id = $1
           AND s.status = 'pending'
           AND p.owner_telegram_id = $2`,
        [userId, Number(options.ownerId)],
      ).catch(() => {});
    } else {
      await pool.query(
        `UPDATE checkpoint_sessions s
         SET status = 'expired'
         FROM shortener_providers p
         WHERE s.provider_id = p.id
           AND s.user_telegram_id = $1
           AND s.status = 'pending'
           AND p.owner_telegram_id IS NULL`,
        [userId],
      ).catch(() => {});
    }
  }

  const { rows } = await pool.query(
    `INSERT INTO checkpoint_sessions (user_telegram_id, provider_id, verification_token, destination_url, status, expires_at)
     VALUES ($1, $2, $3, $4, 'pending', NOW() + ($5::int * INTERVAL '1 minute')) RETURNING id, provider_id, expires_at`,
    [userId, providerId, tokenHash, destination, ttlMinutes],
  );
  return { session: rows[0], token };
}

export async function shortenUrlWithProvider(provider, targetUrl, apiKey, fetchImpl = fetch) {
  if (!apiKey) throw new Error(`Shortener "${provider.name}" has no API key configured.`);
  const built = buildShortenerApiRequest(provider, targetUrl, apiKey);
  let currentUrl = built.url;
  let response = null;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    response = await fetchImpl(currentUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/json, text/plain, */*' },
      signal: AbortSignal.timeout(10000),
    });
    const status = Number(response?.status ?? 200);
    if (status >= 300 && status < 400) {
      if (hop === MAX_REDIRECT_HOPS) {
        throw new Error('Shortener API exceeded maximum redirect limit.');
      }
      const location = typeof response.headers?.get === 'function'
        ? response.headers.get('location')
        : response.headers?.location;
      if (!location) {
        throw new Error(`Shortener API returned HTTP ${status} without a redirect location.`);
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new Error('Shortener API returned an invalid redirect URL.');
      }
      assertPublicHttpsUrl(nextUrl);
      currentUrl = nextUrl.toString();
      continue;
    }
    break;
  }

  const bodyText = await response.text();
  if (!response.ok) {
    try {
      extractShortenedUrl(bodyText, provider);
    } catch (innerError) {
      throw new Error(`HTTP ${response.status}: ${innerError.message}`);
    }
    throw new Error(`Shortener HTTP ${response.status}`);
  }
  const shortUrl = extractShortenedUrl(bodyText, provider);
  return { shortUrl, responseFormat: built.responseFormat };
}

export async function createCheckpointChallenge(pool, config, userId, providerInput, botUsername, fetchImpl = fetch, options = {}) {
  const cleanBot = String(botUsername ?? '').replace(/^@+/, '').trim();
  if (!cleanBot) throw new Error('Delivery Bot username is required to create a verification callback link.');

  const provider = providerInput?.api_endpoint && providerInput?.api_key_ciphertext
    ? providerInput
    : await getShortenerProviderById(pool, providerInput?.id ?? providerInput);
  if (!provider) throw new Error('Shortener provider not found.');
  if (provider.verification_mode === 'unverified') {
    throw new Error(`Shortener "${provider.name}" has verification disabled.`);
  }

  const apiKey = decryptShortenerApiKey(provider, config?.tokenEncryptionKey);
  if (!apiKey) throw new Error(`Shortener "${provider.name}" does not have an API key set.`);

  const token = randomBytes(32).toString('base64url');
  const destinationUrl = validHttpsUrl(`https://t.me/${cleanBot}?start=chk_${token}`);
  const sessionOwnerId = options.ownerId !== undefined ? options.ownerId : (provider.owner_telegram_id ?? null);
  const { session } = await createCheckpointSession(pool, userId, provider.id, destinationUrl, token, {
    expirePrevious: options.expirePrevious === true,
    ownerId: sessionOwnerId,
    ttlMinutes: options.ttlMinutes,
  });

  try {
    const { shortUrl } = await shortenUrlWithProvider(provider, destinationUrl, apiKey, fetchImpl);
    let verifyUrl = shortUrl;
    let redirectCode = null;
    if (options.useRedirectProxy === true) {
      const safeTarget = parseSafeRedirectTarget(shortUrl);
      const candidateCode = generateRedirectCode();
      const proxyUrl = safeTarget ? buildRedirectProxyUrl(config, candidateCode) : null;
      if (proxyUrl && safeTarget) {
        try {
          await pool.query(
            'UPDATE checkpoint_sessions SET redirect_code = $2, short_url = $3 WHERE id = $1',
            [session.id, candidateCode, safeTarget],
          );
          verifyUrl = proxyUrl;
          redirectCode = candidateCode;
        } catch {
          // Keep direct shortUrl fallback if DB migration hasn't applied yet.
        }
      }
    }
    return { shortUrl, verifyUrl, redirectCode, destinationUrl, session, provider };
  } catch (error) {
    await pool.query("UPDATE checkpoint_sessions SET status = 'failed' WHERE id = $1", [session.id]).catch(() => {});
    throw error;
  }
}

function checkpointError(message, code, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

// Verifies a single-use checkpoint token with strict user binding, tenant scope binding,
// expiry, and minimum elapsed time anti-bypass protection.
export async function applyVerifiedCheckpoint(pool, token, verifiedBy, options = {}) {
  if (verifiedBy !== 'callback' && verifiedBy !== 'provider_api') {
    throw checkpointError('Untrusted checkpoint verification method.', 'UNTRUSTED_METHOD');
  }
  const rawToken = String(token ?? '').trim();
  if (!rawToken || rawToken.length < 16 || rawToken.length > 256) {
    throw checkpointError('Checkpoint session invalid or expired.', 'INVALID_TOKEN');
  }
  const tokenHash = hashToken(rawToken);
  const minWaitSeconds = verifiedBy === 'callback'
    ? (options.minWaitSeconds === 0 ? 0 : normalizeMinVerifySeconds(options.minWaitSeconds))
    : 0;
  const nowMs = Date.now();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const sessionResult = await client.query(
      `SELECT s.id, s.user_telegram_id, s.provider_id, s.status, s.issued_at, s.expires_at,
              EXTRACT(EPOCH FROM (NOW() - s.issued_at))::double precision AS elapsed_seconds,
              (s.expires_at <= NOW()) AS is_expired,
              p.checkpoint_minutes, p.name AS provider_name, p.owner_telegram_id
       FROM checkpoint_sessions s JOIN shortener_providers p ON p.id = s.provider_id
       WHERE s.verification_token = $1 FOR UPDATE OF s`,
      [tokenHash],
    );
    if (!sessionResult.rowCount) {
      throw checkpointError('Checkpoint session invalid or expired.', 'NOT_FOUND');
    }
    const session = sessionResult.rows[0];

    // Strict user binding — do not reveal ownership or burn another user's pending link.
    if (options.userId !== undefined && options.userId !== null && String(session.user_telegram_id) !== String(options.userId)) {
      throw checkpointError('Checkpoint session invalid or expired.', 'USER_MISMATCH');
    }

    // Strict tenant/bot-scope binding when verifying on a scoped bot.
    // A creator's bot may also serve global links (owner_telegram_id IS NULL),
    // but must never accept another creator's shortener token.
    if (options.ownerId !== undefined) {
      const sessionOwner = session.owner_telegram_id !== null && session.owner_telegram_id !== undefined
        ? Number(session.owner_telegram_id)
        : null;
      const expectedOwner = options.ownerId !== null ? Number(options.ownerId) : null;
      const scopeAllowed = expectedOwner === null
        ? sessionOwner === null
        : (sessionOwner === expectedOwner || sessionOwner === null);
      if (!scopeAllowed) {
        throw checkpointError('Checkpoint session invalid or expired.', 'SCOPE_MISMATCH');
      }
    }

    if (session.status !== 'pending') {
      throw checkpointError('Checkpoint session is no longer pending.', 'NOT_PENDING');
    }

    const isExpired = typeof session.is_expired === 'boolean'
      ? session.is_expired
      : new Date(session.expires_at).getTime() <= nowMs;
    if (isExpired) {
      await client.query("UPDATE checkpoint_sessions SET status = 'expired' WHERE id = $1", [session.id]);
      await client.query('COMMIT');
      throw checkpointError('Checkpoint session expired.', 'EXPIRED');
    }

    if (minWaitSeconds > 0) {
      const dbElapsed = session.elapsed_seconds !== undefined && session.elapsed_seconds !== null
        ? Number(session.elapsed_seconds)
        : null;
      let elapsedSeconds = Number.isFinite(dbElapsed) ? dbElapsed : null;
      if (elapsedSeconds === null && session.issued_at) {
        const issuedMs = new Date(session.issued_at).getTime();
        if (Number.isFinite(issuedMs)) elapsedSeconds = (nowMs - issuedMs) / 1000;
      }
      if (elapsedSeconds !== null && elapsedSeconds < minWaitSeconds) {
        const remainingSeconds = Math.max(1, Math.ceil(minWaitSeconds - elapsedSeconds));
        throw checkpointError(
          `Verification completed too fast. Please wait ${remainingSeconds} more second(s).`,
          'TOO_FAST',
          { remainingSeconds },
        );
      }
    }

    const expiresAt = new Date(nowMs + Number(session.checkpoint_minutes) * 60 * 1000);
    await client.query("UPDATE checkpoint_sessions SET status = 'verified', verified_at = NOW() WHERE id = $1", [session.id]);
    if (options.expireOtherPending === true) {
      if (session.owner_telegram_id !== null && session.owner_telegram_id !== undefined) {
        await client.query(
          `UPDATE checkpoint_sessions s
           SET status = 'expired'
           FROM shortener_providers p
           WHERE s.provider_id = p.id
             AND s.user_telegram_id = $1
             AND s.status = 'pending'
             AND s.id <> $2
             AND p.owner_telegram_id = $3`,
          [session.user_telegram_id, session.id, Number(session.owner_telegram_id)],
        ).catch(() => {});
      } else {
        await client.query(
          `UPDATE checkpoint_sessions s
           SET status = 'expired'
           FROM shortener_providers p
           WHERE s.provider_id = p.id
             AND s.user_telegram_id = $1
             AND s.status = 'pending'
             AND s.id <> $2
             AND p.owner_telegram_id IS NULL`,
          [session.user_telegram_id, session.id],
        ).catch(() => {});
      }
    }
    if (session.owner_telegram_id !== null && session.owner_telegram_id !== undefined) {
      await client.query(
        `INSERT INTO creator_checkpoint_states (user_telegram_id, owner_telegram_id, last_provider_id, checkpoint_expires_at, completed_count)
         VALUES ($1, $2, $3, $4, 1)
         ON CONFLICT (user_telegram_id, owner_telegram_id) DO UPDATE SET last_provider_id = EXCLUDED.last_provider_id,
           checkpoint_expires_at = EXCLUDED.checkpoint_expires_at,
           completed_count = creator_checkpoint_states.completed_count + 1, updated_at = NOW()`,
        [session.user_telegram_id, Number(session.owner_telegram_id), session.provider_id, expiresAt],
      );
    } else {
      await client.query(
        `INSERT INTO user_checkpoint_state (user_telegram_id, last_provider_id, checkpoint_expires_at, completed_count)
         VALUES ($1, $2, $3, 1)
         ON CONFLICT (user_telegram_id) DO UPDATE SET last_provider_id = EXCLUDED.last_provider_id,
           checkpoint_expires_at = EXCLUDED.checkpoint_expires_at,
           completed_count = user_checkpoint_state.completed_count + 1, updated_at = NOW()`,
        [session.user_telegram_id, session.provider_id, expiresAt],
      );
    }
    await client.query('COMMIT');
    return {
      userId: session.user_telegram_id,
      providerId: session.provider_id,
      providerName: session.provider_name,
      ownerTelegramId: session.owner_telegram_id ?? null,
      checkpointMinutes: Number(session.checkpoint_minutes),
      expiresAt,
    };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

export async function expireCheckpointSessions(pool) {
  const result = await pool.query(
    "UPDATE checkpoint_sessions SET status = 'expired' WHERE status = 'pending' AND expires_at <= NOW() RETURNING id",
  );
  return result.rowCount;
}

export function buildShortenerApiRequest(provider, targetUrl, apiKey) {
  const endpoint = validHttpsUrl(provider.api_endpoint);
  const params = new URL(endpoint);
  if (apiKey) params.searchParams.set(provider.api_key_param || 'api', apiKey);
  params.searchParams.set(provider.target_url_param || 'url', validHttpsUrl(targetUrl));
  return { url: params.toString(), responseUrlPath: provider.response_url_path, responseFormat: provider.response_format };
}
