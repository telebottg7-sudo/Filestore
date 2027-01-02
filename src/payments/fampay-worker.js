import { ecoEnabled, maintenanceDelay, subscribeRuntimeSignal } from '../database/eco.js';
import { scanPendingFamPaySessions } from './fampay.js';

export function startFamPayVerificationWorker(pool, config, logger, telegram, botId = null, intervalMs = 20_000) {
  let stopped = false;
  let running = false;
  let timer, unsubscribe, wakePending = false, scheduledAt = 0;
  function schedule(delay) {
    if (stopped) return;
    const due = Date.now() + delay;
    if (scheduledAt && scheduledAt <= due) return;
    clearTimeout(timer);
    scheduledAt = due;
    timer = setTimeout(() => { scheduledAt = 0; void tick(); }, delay);
    timer.unref?.();
  }

  async function tick() {
    if (stopped || running) return;
    running = true;
    let nextDelay = intervalMs;
    try {
      const settled = await scanPendingFamPaySessions(pool, config, logger, undefined, config?.notifyTelegram ?? telegram);
      for (const item of settled) {
        const session = item.session;
        const targetBotId = session.metadata?.deliveryBotId;
        if (botId && targetBotId && String(targetBotId) !== String(botId)) continue;

        let msg;
        if (item.fulfilled?.type === 'premium') {
          msg = `✅ FamPay UPI payment verified!\nPlan: ${item.fulfilled.plan ?? 'Premium'}\nUTR: ${item.utr ?? 'matched'}\nYour Premium access is now active.`;
        } else if (item.fulfilled?.type === 'paid_batch') {
          msg = `✅ FamPay UPI payment verified!\nUTR: ${item.utr ?? 'matched'}\nYour batch (${item.fulfilled.fileCount ?? ''} files) is now unlocked. Use /batch_get <code> to receive all files.`;
        } else {
          msg = `✅ FamPay UPI payment verified!\nUTR: ${item.utr ?? 'matched'}\nYour file is now unlocked. Use /get <file_code> or open your share link to receive it.`;
        }

        try {
          await telegram.sendMessage(session.user_telegram_id, msg);
        } catch (notifyErr) {
          logger?.warn({ userId: session.user_telegram_id, error: notifyErr.message }, 'FamPay activation notification failed');
        }
      }
      if (ecoEnabled(pool)) {
        const { rows } = await pool.query("SELECT EXISTS (SELECT 1 FROM payment_sessions WHERE method='fampay' AND status='pending' AND expires_at > NOW()) AS active");
        if (!rows[0]?.active) nextDelay = maintenanceDelay(pool, intervalMs);
      }
    } catch (error) {
      logger?.warn({ error: error.message }, 'FamPay background verification tick failed');
    } finally {
      running = false;
      if (ecoEnabled(pool)) { schedule(wakePending ? intervalMs : nextDelay); wakePending = false; }
    }
  }

  if (ecoEnabled(pool)) {
    unsubscribe = subscribeRuntimeSignal('fampay-checkout', () => { if (running) wakePending = true; else schedule(intervalMs); });
    void tick();
  } else {
    timer = setInterval(() => void tick(), intervalMs);
    timer.unref?.();
  }
  return {
    stop() {
      stopped = true;
      unsubscribe?.();
      clearInterval(timer);
      clearTimeout(timer);
    },
  };
}
