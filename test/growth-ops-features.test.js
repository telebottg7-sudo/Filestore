import test from 'node:test';
import assert from 'node:assert/strict';
import {
  recordCheckpointEvent,
  resetProviderFailures,
  recordProviderFailureAndMaybeAlert,
  getShortenerAnalytics,
} from '../src/access/checkpoint-analytics.js';
import {
  normalizePromoCode,
  computeDiscountedMinor,
  createPromoCode,
  redeemPromoForUser,
} from '../src/payments/promo-repository.js';
import {
  parseTelegramId,
  isUserBanned,
  banUser,
  unbanUser,
} from '../src/access/bans-repository.js';
import {
  updateShareLinkLimits,
  tryClaimShareLink,
} from '../src/storage/share-links-repository.js';
import {
  saveBroadcastTemplate,
  listBroadcastTemplates,
  deleteBroadcastTemplate,
  getBroadcastDeliveryReport,
} from '../src/broadcast/templates-repository.js';
import { handleGrowthOpsRoutes } from '../src/web/routes/growth-ops-routes.js';

test('shortener analytics aggregates counts and computes completion rate', async () => {
  const seen = [];
  const pool = {
    isMock: false,
    async query(sql, params = []) {
      seen.push({ sql, params });
      if (sql.includes('INSERT INTO checkpoint_events')) return { rowCount: 1, rows: [] };
      if (sql.includes('FROM checkpoint_events e')) {
        return {
          rows: [{ started: 10, verified: 6, too_fast: 2, expired: 1, failed: 1, skipped_failover: 1 }],
        };
      }
      if (sql.includes('FROM shortener_providers p')) {
        return {
          rows: [{
            id: 7,
            name: 'GPLinks',
            consecutive_failures: 1,
            last_failover_alert_at: null,
            started: 10,
            verified: 6,
            too_fast: 2,
            expired: 1,
            failed: 1,
            skipped_failover: 1,
          }],
        };
      }
      return { rows: [] };
    },
  };

  await recordCheckpointEvent(pool, { providerId: 7, ownerTelegramId: 101, userTelegramId: 555, eventType: 'started' });
  await recordCheckpointEvent(pool, { providerId: 7, ownerTelegramId: 101, userTelegramId: 555, eventType: 'invalid_event' });
  assert.equal(seen.length, 1);

  const report = await getShortenerAnalytics(pool, 101, 30);
  assert.equal(report.days, 30);
  assert.equal(report.totals.completionRate, 60);
  assert.equal(report.totals.tooFast, 2);
  assert.equal(report.providers[0].name, 'GPLinks');
  assert.equal(report.providers[0].consecutiveFailures, 1);
});

test('failover alert fires after 3 consecutive failures and respects 30-min cooldown', async () => {
  let failures = 0;
  let lastAlertAt = null;
  const sentMessages = [];
  const pool = {
    isMock: false,
    async query(sql, params = []) {
      if (sql.includes('SET consecutive_failures = COALESCE')) {
        failures += 1;
        return {
          rows: [{
            id: 3,
            name: 'ShrinkMe',
            owner_telegram_id: 222,
            consecutive_failures: failures,
            last_failover_alert_at: lastAlertAt,
          }],
        };
      }
      if (sql.includes('SET last_failover_alert_at = NOW()')) {
        lastAlertAt = new Date().toISOString();
        return { rowCount: 1, rows: [] };
      }
      if (sql.includes('SET consecutive_failures = 0')) {
        failures = 0;
        return { rowCount: 1, rows: [] };
      }
      return { rows: [] };
    },
  };
  const config = {
    notifyTelegram: {
      async sendMessage(chatId, text) {
        sentMessages.push({ chatId, text });
      },
    },
    adminIds: [1572773888],
  };

  assert.equal(await recordProviderFailureAndMaybeAlert(pool, { provider: { id: 3 }, errorMessage: 'timeout', config }), false);
  assert.equal(await recordProviderFailureAndMaybeAlert(pool, { provider: { id: 3 }, errorMessage: 'timeout', config }), false);
  assert.equal(await recordProviderFailureAndMaybeAlert(pool, { provider: { id: 3 }, errorMessage: '502 bad gateway', config }), true);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].chatId, 222);

  // 4th failure within cooldown must NOT spam another alert
  assert.equal(await recordProviderFailureAndMaybeAlert(pool, { provider: { id: 3 }, errorMessage: 'still down', config }), false);
  assert.equal(sentMessages.length, 1);

  await resetProviderFailures(pool, 3);
  assert.equal(failures, 0);
});

test('promo code helpers, validation, and free_days redemption work safely', async () => {
  assert.equal(normalizePromoCode('  save-20  '), 'SAVE-20');
  assert.throws(() => normalizePromoCode('ab'), /3–24/);

  assert.deepEqual(computeDiscountedMinor(10000, { discount_type: 'percent', discount_value: 25 }), {
    finalMinor: 7500,
    discountMinor: 2500,
  });
  assert.deepEqual(computeDiscountedMinor(5000, { discount_type: 'fixed_inr', discount_value: 9999 }), {
    finalMinor: 0,
    discountMinor: 5000,
  });

  const queries = [];
  const client = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (sql.includes('FROM promo_codes') && sql.includes('FOR UPDATE')) {
        return {
          rows: [{
            id: 9,
            code: 'TRIAL7',
            owner_telegram_id: 101,
            applies_to: 'all',
            discount_type: 'free_days',
            discount_value: 7,
            max_uses: 10,
            used_count: 2,
            expires_at: new Date(Date.now() + 86_400_000).toISOString(),
            is_enabled: true,
            created_by: 101,
          }],
        };
      }
      if (sql.includes('FROM promo_redemptions')) return { rowCount: 0, rows: [] };
      return { rowCount: 1, rows: [] };
    },
    release() {},
  };
  const pool = {
    isMock: false,
    async connect() { return client; },
    async query(sql, params = []) {
      return {
        rows: [{
          id: 10,
          code: params[0],
          applies_to: params[2],
          discount_type: params[3],
          discount_value: params[4],
          max_uses: params[5],
          used_count: 0,
          expires_at: params[6],
          is_enabled: true,
          created_at: new Date().toISOString(),
        }],
      };
    },
  };

  await assert.rejects(
    createPromoCode(pool, { code: 'TOO_BIG', discountType: 'percent', discountValue: 150 }),
    /cannot exceed 100%/,
  );
  const created = await createPromoCode(pool, { code: 'save10', ownerScope: 101, discountType: 'percent', discountValue: 10, maxUses: 50 });
  assert.equal(created.code, 'SAVE10');

  const redeemed = await redeemPromoForUser(pool, { rawCode: 'trial7', userId: 777, ownerScope: 101 });
  assert.equal(redeemed.freeDaysGranted, 7);
  assert.ok(queries.some((q) => q.sql.includes('INSERT INTO premium_memberships') && q.sql.includes('granted_by') && !q.sql.includes('note')));
});

test('share link expiry and atomic max-claims enforcement', async () => {
  const pool = {
    isMock: false,
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('UPDATE share_links SET ') && !s.includes('claim_count = COALESCE')) {
        return { rows: [{ id: params[0], expires_at: params[1] ?? null, max_claims: params[2] ?? null, claim_count: 0 }] };
      }
      if (s.includes('SET claim_count = COALESCE(claim_count, 0) + 1')) {
        return { rowCount: 1, rows: [{ id: params[0], claim_count: 1, max_claims: 5 }] };
      }
      return { rowCount: 0, rows: [] };
    },
  };

  const future = new Date(Date.now() + 3600_000).toISOString();
  const updated = await updateShareLinkLimits(pool, 42, { expiresAt: future, maxClaims: 5 }, 101);
  assert.equal(updated.max_claims, 5);

  const claimed = await tryClaimShareLink(pool, 42);
  assert.equal(claimed.allowed, true);
  assert.equal(claimed.row.claim_count, 1);

  await assert.rejects(updateShareLinkLimits(pool, 42, { maxClaims: -1 }, 101), /between 1 and 1,000,000/);
  const cleared = await updateShareLinkLimits(pool, 42, { maxClaims: 0 }, 101);
  assert.ok(cleared);
});

test('banned users CRUD and self-ban protection in growth-ops-routes', async () => {
  assert.equal(parseTelegramId('123456'), 123456);
  assert.throws(() => parseTelegramId('abc'), /positive number/);

  const bans = [];
  const pool = {
    isMock: false,
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('INSERT INTO banned_users')) {
        const rec = { id: bans.length + 1, user_telegram_id: params[0], owner_telegram_id: params[1], reason: params[2], expires_at: params[3], created_at: new Date().toISOString() };
        bans.push(rec);
        return { rows: [rec] };
      }
      if (s.includes('SELECT id, owner_telegram_id, reason, expires_at FROM banned_users')) {
        const found = bans.find((b) => Number(b.user_telegram_id) === Number(params[0]));
        return { rows: found ? [found] : [] };
      }
      if (s.includes('DELETE FROM banned_users')) {
        const idx = bans.findIndex((b) => b.id === params[0] || Number(b.user_telegram_id) === params[0]);
        if (idx >= 0) { bans.splice(idx, 1); return { rowCount: 1 }; }
        return { rowCount: 0 };
      }
      return { rows: [] };
    },
  };

  await banUser(pool, { userTelegramId: '999111', ownerScope: 101, reason: 'spam', bannedBy: 101 });
  assert.ok(await isUserBanned(pool, 999111, 101));
  assert.equal(await unbanUser(pool, 999111, 101), true);
  assert.equal(await isUserBanned(pool, 999111, 101), null);

  let sent = null;
  await handleGrowthOpsRoutes({
    req: {},
    res: {},
    method: 'POST',
    pathname: '/api/panel/bans',
    parsedUrl: new URL('http://localhost/api/panel/bans'),
    auth: { userId: 101, isOwner: false },
    ownerScope: 101,
    pool,
    sendJson: (_r, code, data) => { sent = { code, data }; },
    readJsonBody: async () => ({ userTelegramId: '101', reason: 'test' }),
  });
  assert.equal(sent.code, 400);
  assert.match(sent.data.error, /own account/);
});

test('broadcast templates validation and delivery report aggregation', async () => {
  const pool = {
    isMock: false,
    async query(sql, params = []) {
      if (sql.includes('INSERT INTO broadcast_templates')) {
        return {
          rows: [{
            id: 5,
            name: params[1],
            message_text: params[2],
            button_text: params[3],
            button_url: params[4],
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }],
        };
      }
      if (sql.includes('SELECT * FROM broadcast_templates')) {
        return { rows: [{ id: 5, name: 'Promo', message_text: 'Hi!', button_text: null, button_url: null }] };
      }
      if (sql.includes('DELETE FROM broadcast_templates')) {
        return { rowCount: 1 };
      }
      if (sql.includes('SELECT * FROM creator_broadcasts')) {
        return { rows: [{ id: 12, status: 'completed', total_recipients: 100, scheduled_at: null, started_at: null, completed_at: null }] };
      }
      if (sql.includes('FROM creator_broadcast_recipients') && sql.includes('FILTER')) {
        return { rows: [{ sent: 88, pending: 0, sending: 0, skipped: 2, failed: 10, blocked: 7 }] };
      }
      if (sql.includes('GROUP BY 1')) {
        return { rows: [{ code: '403', count: 7 }, { code: '429', count: 3 }] };
      }
      return { rows: [] };
    },
  };

  await assert.rejects(
    saveBroadcastTemplate(pool, { name: 'Bad', messageText: 'hi', buttonText: 'Go', buttonUrl: 'http://insecure.example' }),
    /https:\/\//,
  );
  const tpl = await saveBroadcastTemplate(pool, { ownerScope: 101, name: 'Launch', messageText: 'Hello!', buttonText: 'Open', buttonUrl: 'https://t.me/testbot' });
  assert.equal(tpl.name, 'Launch');
  assert.equal((await listBroadcastTemplates(pool, 101)).length, 1);
  assert.equal(await deleteBroadcastTemplate(pool, 5, 101), true);

  const report = await getBroadcastDeliveryReport(pool, 12, 101);
  assert.equal(report.sent, 88);
  assert.equal(report.blocked, 7);
  assert.equal(report.failed, 10);
  assert.equal(report.errors.length, 2);
});
