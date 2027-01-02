export function normalizePromoCode(raw) {
  const code = String(raw ?? '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  if (code.length < 3 || code.length > 24) {
    throw new Error('Promo code must be 3–24 letters, numbers, hyphens, or underscores.');
  }
  return code;
}

export function computeDiscountedMinor(priceMinor, promo) {
  const base = Math.max(0, Math.round(Number(priceMinor || 0)));
  if (!promo || !base) return { finalMinor: base, discountMinor: 0 };
  if (promo.discount_type === 'percent') {
    const pct = Math.max(1, Math.min(100, Number(promo.discount_value || 0)));
    const discountMinor = Math.min(base, Math.round((base * pct) / 100));
    return { finalMinor: Math.max(0, base - discountMinor), discountMinor };
  }
  if (promo.discount_type === 'fixed_inr') {
    const discountMinor = Math.min(base, Math.max(0, Math.round(Number(promo.discount_value || 0))));
    return { finalMinor: Math.max(0, base - discountMinor), discountMinor };
  }
  return { finalMinor: base, discountMinor: 0 };
}

function serializePromo(r) {
  return {
    id: Number(r.id),
    code: r.code,
    appliesTo: r.applies_to,
    discountType: r.discount_type,
    discountValue: Number(r.discount_value),
    maxUses: r.max_uses === null || r.max_uses === undefined ? null : Number(r.max_uses),
    usedCount: Number(r.used_count || 0),
    expiresAt: r.expires_at ?? null,
    isEnabled: Boolean(r.is_enabled),
    isExpired: Boolean(r.expires_at && new Date(r.expires_at).getTime() <= Date.now()),
    createdAt: r.created_at,
  };
}

export async function listPromoCodes(pool, ownerScope = null) {
  const hasOwner = ownerScope !== null && ownerScope !== undefined;
  const { rows } = hasOwner
    ? await pool.query(
        'SELECT * FROM promo_codes WHERE owner_telegram_id = $1 ORDER BY created_at DESC LIMIT 100',
        [Number(ownerScope)],
      )
    : await pool.query(
        'SELECT * FROM promo_codes WHERE owner_telegram_id IS NULL ORDER BY created_at DESC LIMIT 100',
      );
  return rows.map(serializePromo);
}

export async function createPromoCode(pool, { code, ownerScope = null, appliesTo = 'all', discountType = 'percent', discountValue, maxUses = null, expiresAt = null, createdBy = null }) {
  const cleanCode = normalizePromoCode(code);
  if (!['all', 'premium', 'paid_link'].includes(appliesTo)) {
    throw new Error('Applies-to must be all, premium, or paid_link.');
  }
  if (!['percent', 'fixed_inr', 'free_days'].includes(discountType)) {
    throw new Error('Invalid discount type.');
  }
  const value = Math.round(Number(discountValue));
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error('Discount value must be a positive integer.');
  }
  if (discountType === 'percent' && value > 100) {
    throw new Error('Percentage discount cannot exceed 100%.');
  }
  if (discountType === 'free_days' && value > 365) {
    throw new Error('Free trial days cannot exceed 365.');
  }
  if (discountType === 'fixed_inr' && value > 10_000_000) {
    throw new Error('Fixed discount is too large.');
  }

  let safeMaxUses = null;
  if (maxUses !== undefined && maxUses !== null && String(maxUses).trim() !== '') {
    const parsedMax = Number(maxUses);
    if (!Number.isInteger(parsedMax) || parsedMax < 1 || parsedMax > 1_000_000) {
      throw new Error('Max uses must be between 1 and 1,000,000.');
    }
    safeMaxUses = parsedMax;
  }

  let expiresDate = null;
  if (expiresAt !== undefined && expiresAt !== null && String(expiresAt).trim() !== '') {
    const parsed = new Date(expiresAt);
    if (Number.isNaN(parsed.getTime())) throw new Error('Invalid expiry date.');
    if (parsed.getTime() <= Date.now()) throw new Error('Expiry must be in the future.');
    expiresDate = parsed.toISOString();
  }

  const ownerVal = ownerScope === null || ownerScope === undefined ? null : Number(ownerScope);
  const { rows } = await pool.query(
    `INSERT INTO promo_codes (code, owner_telegram_id, applies_to, discount_type, discount_value, max_uses, expires_at, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING *`,
    [cleanCode, ownerVal, appliesTo, discountType, value, safeMaxUses, expiresDate, createdBy ? Number(createdBy) : null],
  );
  return serializePromo(rows[0]);
}

export async function setPromoCodeEnabled(pool, id, enabled, ownerScope = null) {
  const numId = Number(id);
  if (!Number.isSafeInteger(numId) || numId <= 0) throw new Error('Invalid promo ID.');
  const hasOwner = ownerScope !== null && ownerScope !== undefined;
  const { rows } = hasOwner
    ? await pool.query(
        'UPDATE promo_codes SET is_enabled = $2, updated_at = NOW() WHERE id = $1 AND owner_telegram_id = $3 RETURNING *',
        [numId, Boolean(enabled), Number(ownerScope)],
      )
    : await pool.query(
        'UPDATE promo_codes SET is_enabled = $2, updated_at = NOW() WHERE id = $1 AND owner_telegram_id IS NULL RETURNING *',
        [numId, Boolean(enabled)],
      );
  return rows[0] ? serializePromo(rows[0]) : null;
}

export async function deletePromoCode(pool, id, ownerScope = null) {
  const numId = Number(id);
  if (!Number.isSafeInteger(numId) || numId <= 0) throw new Error('Invalid promo ID.');
  const hasOwner = ownerScope !== null && ownerScope !== undefined;
  const { rowCount } = hasOwner
    ? await pool.query('DELETE FROM promo_codes WHERE id = $1 AND owner_telegram_id = $2', [numId, Number(ownerScope)])
    : await pool.query('DELETE FROM promo_codes WHERE id = $1 AND owner_telegram_id IS NULL', [numId]);
  return rowCount > 0;
}

export async function redeemPromoForUser(pool, { rawCode, userId, ownerScope = null, targetType = 'premium', targetId = null, basePriceMinor = 0 }) {
  const code = normalizePromoCode(rawCode);
  const uid = Number(userId);
  const ownerVal = ownerScope === null || ownerScope === undefined ? null : Number(ownerScope);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const promoRes = await client.query(
      `SELECT * FROM promo_codes
       WHERE UPPER(code) = $1
         AND (owner_telegram_id IS NOT DISTINCT FROM $2)
       LIMIT 1
       FOR UPDATE`,
      [code, ownerVal],
    );
    const promo = promoRes.rows[0];
    if (!promo || !promo.is_enabled) throw new Error('Promo code not found or disabled.');
    if (promo.expires_at && new Date(promo.expires_at).getTime() <= Date.now()) {
      throw new Error('This promo code has expired.');
    }
    if (promo.max_uses !== null && Number(promo.used_count) >= Number(promo.max_uses)) {
      throw new Error('This promo code has reached its usage limit.');
    }
    if (promo.applies_to !== 'all' && promo.applies_to !== targetType) {
      throw new Error(`This promo code only applies to ${promo.applies_to.replace('_', ' ')}.`);
    }

    const dup = await client.query(
      `SELECT 1 FROM promo_redemptions
       WHERE promo_id = $1 AND user_telegram_id = $2 AND target_type = $3 AND (target_id IS NOT DISTINCT FROM $4)
       LIMIT 1`,
      [promo.id, uid, targetType, targetId],
    );
    if (dup.rowCount) throw new Error('You have already used this promo code.');

    const { finalMinor, discountMinor } = computeDiscountedMinor(basePriceMinor, promo);
    await client.query('UPDATE promo_codes SET used_count = used_count + 1, updated_at = NOW() WHERE id = $1', [promo.id]);
    await client.query(
      `INSERT INTO promo_redemptions (promo_id, user_telegram_id, target_type, target_id, discount_applied_minor)
       VALUES ($1, $2, $3, $4, $5)`,
      [promo.id, uid, targetType, targetId, discountMinor],
    );

    if (promo.discount_type === 'free_days') {
      const days = Math.max(1, Math.min(365, Number(promo.discount_value)));
      await client.query('INSERT INTO users (telegram_id) VALUES ($1) ON CONFLICT (telegram_id) DO NOTHING', [uid]);
      await client.query(
        `INSERT INTO premium_memberships (user_telegram_id, owner_telegram_id, status, starts_at, expires_at, source, granted_by)
         VALUES ($1, $2, 'active', NOW(), NOW() + ($3::int * INTERVAL '1 day'), 'promo', $4)`,
        [uid, ownerVal, days, promo.created_by ?? null],
      );
      await client.query('COMMIT');
      return { promo: serializePromo(promo), freeDaysGranted: days, finalMinor: 0, discountMinor: 0 };
    }

    await client.query('COMMIT');
    return { promo: serializePromo(promo), freeDaysGranted: 0, finalMinor, discountMinor };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch {}
    throw error;
  } finally {
    client.release();
  }
}
