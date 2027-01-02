const ALLOWED_EVENTS = new Set(['started', 'verified', 'too_fast', 'expired', 'failed', 'skipped_failover']);
const FAILOVER_ALERT_THRESHOLD = 3;
const FAILOVER_ALERT_COOLDOWN_MINUTES = 30;

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export async function recordCheckpointEvent(pool, { providerId = null, ownerTelegramId = null, userTelegramId = null, eventType }) {
  if (!pool || pool.isMock || !ALLOWED_EVENTS.has(eventType)) return;
  try {
    await pool.query(
      `INSERT INTO checkpoint_events (provider_id, owner_telegram_id, user_telegram_id, event_type)
       VALUES ($1, $2, $3, $4)`,
      [
        providerId !== null && providerId !== undefined ? Number(providerId) : null,
        ownerTelegramId !== null && ownerTelegramId !== undefined ? Number(ownerTelegramId) : null,
        userTelegramId !== null && userTelegramId !== undefined ? Number(userTelegramId) : null,
        eventType,
      ],
    );
  } catch {
    // Non-fatal analytics write
  }
}

export async function resetProviderFailures(pool, providerId) {
  if (!pool || pool.isMock || !providerId) return;
  try {
    await pool.query(
      'UPDATE shortener_providers SET consecutive_failures = 0 WHERE id = $1 AND consecutive_failures > 0',
      [Number(providerId)],
    );
  } catch {}
}

export async function recordProviderFailureAndMaybeAlert(pool, { provider, errorMessage = '', ownerId = null, config = null, logger = null }) {
  if (!pool || pool.isMock || !provider?.id) return false;
  let row = null;
  try {
    const res = await pool.query(
      `UPDATE shortener_providers
       SET consecutive_failures = COALESCE(consecutive_failures, 0) + 1,
           last_test_status = 'failed',
           last_test_error = $2,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, name, owner_telegram_id, consecutive_failures, last_failover_alert_at`,
      [Number(provider.id), String(errorMessage || 'Shortener API error').slice(0, 500)],
    );
    row = res.rows[0] ?? null;
  } catch {
    return false;
  }
  if (!row) return false;

  const failures = Number(row.consecutive_failures || 0);
  if (failures < FAILOVER_ALERT_THRESHOLD) return false;

  const lastAlertMs = row.last_failover_alert_at ? new Date(row.last_failover_alert_at).getTime() : 0;
  if (lastAlertMs && Date.now() - lastAlertMs < FAILOVER_ALERT_COOLDOWN_MINUTES * 60 * 1000) {
    return false;
  }

  const telegram = config?.notifyTelegram;
  if (!telegram) return false;

  const targets = row.owner_telegram_id !== null && row.owner_telegram_id !== undefined
    ? [Number(row.owner_telegram_id)]
    : (Array.isArray(config?.adminIds) ? config.adminIds.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0) : []);
  if (!targets.length) return false;

  await pool.query(
    'UPDATE shortener_providers SET last_failover_alert_at = NOW() WHERE id = $1',
    [Number(provider.id)],
  ).catch(() => {});

  const safeName = escapeHtml(row.name || `#${row.id}`);
  const safeErr = escapeHtml(String(errorMessage || 'Unknown error').slice(0, 180));
  const msg = [
    '⚠️ <b>Shortener Failover Alert</b>',
    '━━━━━━━━━━━━━━━━━━',
    `Provider <b>${safeName}</b> failed <b>${failures}</b> times in a row and was skipped.`,
    `<i>Reason:</i> <code>${safeErr}</code>`,
    '',
    'Check your API key or endpoint in <b>URL Shorteners</b>.',
  ].join('\n');

  let sent = false;
  for (const chatId of targets) {
    try {
      await telegram.sendMessage(chatId, msg, { parse_mode: 'HTML' });
      sent = true;
    } catch (err) {
      logger?.warn?.({ chatId, error: err?.message }, 'Could not deliver shortener failover alert');
    }
  }
  return sent;
}

export async function getShortenerAnalytics(pool, ownerScope = null, days = 7) {
  const safeDays = [1, 7, 14, 30].includes(Number(days)) ? Number(days) : 7;
  if (!pool || pool.isMock) {
    return { days: safeDays, totals: { started: 0, verified: 0, tooFast: 0, expired: 0, failed: 0, skippedFailover: 0, completionRate: 0 }, providers: [] };
  }
  const hasOwner = ownerScope !== null && ownerScope !== undefined;
  const params = hasOwner ? [safeDays, Number(ownerScope)] : [safeDays];
  const ownerClause = hasOwner ? 'AND e.owner_telegram_id = $2' : 'AND e.owner_telegram_id IS NULL';
  const providerScope = hasOwner ? 'WHERE p.owner_telegram_id = $2' : 'WHERE p.owner_telegram_id IS NULL';

  try {
    const totalsRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE e.event_type = 'started')::int AS started,
         COUNT(*) FILTER (WHERE e.event_type = 'verified')::int AS verified,
         COUNT(*) FILTER (WHERE e.event_type = 'too_fast')::int AS too_fast,
         COUNT(*) FILTER (WHERE e.event_type = 'expired')::int AS expired,
         COUNT(*) FILTER (WHERE e.event_type = 'failed')::int AS failed,
         COUNT(*) FILTER (WHERE e.event_type = 'skipped_failover')::int AS skipped_failover
       FROM checkpoint_events e
       WHERE e.created_at >= NOW() - ($1::int * INTERVAL '1 day')
       ${ownerClause}`,
      params,
    );
    const provRes = await pool.query(
      `SELECT p.id, p.name, p.consecutive_failures, p.last_failover_alert_at,
              COUNT(*) FILTER (WHERE e.event_type = 'started')::int AS started,
              COUNT(*) FILTER (WHERE e.event_type = 'verified')::int AS verified,
              COUNT(*) FILTER (WHERE e.event_type = 'too_fast')::int AS too_fast,
              COUNT(*) FILTER (WHERE e.event_type = 'expired')::int AS expired,
              COUNT(*) FILTER (WHERE e.event_type = 'failed')::int AS failed,
              COUNT(*) FILTER (WHERE e.event_type = 'skipped_failover')::int AS skipped_failover
       FROM shortener_providers p
       LEFT JOIN checkpoint_events e
         ON e.provider_id = p.id
         AND e.created_at >= NOW() - ($1::int * INTERVAL '1 day')
       ${providerScope}
       GROUP BY p.id
       ORDER BY p.priority ASC, p.id ASC`,
      params,
    );
    const t = totalsRes.rows[0] || {};
    const started = Number(t.started || 0);
    const verified = Number(t.verified || 0);
    return {
      days: safeDays,
      totals: {
        started,
        verified,
        tooFast: Number(t.too_fast || 0),
        expired: Number(t.expired || 0),
        failed: Number(t.failed || 0),
        skippedFailover: Number(t.skipped_failover || 0),
        completionRate: started > 0 ? Math.min(100, Math.round((verified / started) * 100)) : 0,
      },
      providers: provRes.rows.map((p) => {
        const ps = Number(p.started || 0);
        const pv = Number(p.verified || 0);
        return {
          id: Number(p.id),
          name: p.name,
          consecutiveFailures: Number(p.consecutive_failures || 0),
          lastFailoverAlertAt: p.last_failover_alert_at ?? null,
          started: ps,
          verified: pv,
          tooFast: Number(p.too_fast || 0),
          expired: Number(p.expired || 0),
          failed: Number(p.failed || 0),
          skippedFailover: Number(p.skipped_failover || 0),
          completionRate: ps > 0 ? Math.min(100, Math.round((pv / ps) * 100)) : 0,
        };
      }),
    };
  } catch (error) {
    if (error?.code === '42P01' || error?.code === '42703') {
      return { days: safeDays, totals: { started: 0, verified: 0, tooFast: 0, expired: 0, failed: 0, skippedFailover: 0, completionRate: 0 }, providers: [] };
    }
    throw error;
  }
}
