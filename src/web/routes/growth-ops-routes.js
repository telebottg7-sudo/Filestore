import { getShortenerAnalytics } from '../../access/checkpoint-analytics.js';
import { listBannedUsers, banUser, unbanUser } from '../../access/bans-repository.js';
import { listPromoCodes, createPromoCode, setPromoCodeEnabled, deletePromoCode } from '../../payments/promo-repository.js';

export async function handleGrowthOpsRoutes({ req, res, method, pathname, parsedUrl, auth, ownerScope, pool, sendJson, readJsonBody }) {
  const respond = (...args) => { sendJson(...args); return true; };

  // 1. Shortener click & bypass analytics
  if (method === 'GET' && pathname === '/api/panel/shorteners/analytics') {
    const days = Number(parsedUrl?.searchParams?.get('days') || 7);
    const analytics = await getShortenerAnalytics(pool, ownerScope, days);
    return respond(res, 200, { analytics });
  }

  // 2. Promo / discount codes (tenant-scoped)
  if (method === 'GET' && pathname === '/api/panel/promos') {
    const promos = await listPromoCodes(pool, ownerScope).catch(() => []);
    return respond(res, 200, { promos });
  }
  if (method === 'POST' && pathname === '/api/panel/promos') {
    const body = await readJsonBody(req);
    const promo = await createPromoCode(pool, {
      code: body.code,
      ownerScope,
      appliesTo: body.appliesTo || 'all',
      discountType: body.discountType || 'percent',
      discountValue: body.discountValue,
      maxUses: body.maxUses,
      expiresAt: body.expiresAt,
      createdBy: auth.userId,
    });
    return respond(res, 201, { ok: true, promo });
  }
  const promoMatch = pathname.match(/^\/api\/panel\/promos\/(\d+)$/);
  if (promoMatch) {
    const id = Number(promoMatch[1]);
    if (method === 'PATCH') {
      const body = await readJsonBody(req);
      const promo = await setPromoCodeEnabled(pool, id, Boolean(body.isEnabled), ownerScope);
      if (!promo) return respond(res, 404, { error: 'Promo code not found.' });
      return respond(res, 200, { ok: true, promo });
    }
    if (method === 'DELETE') {
      const ok = await deletePromoCode(pool, id, ownerScope);
      if (!ok) return respond(res, 404, { error: 'Promo code not found.' });
      return respond(res, 200, { ok: true });
    }
  }

  // 3. Banned / blocked users (tenant-scoped for creators, platform-wide for owners)
  if (method === 'GET' && pathname === '/api/panel/bans') {
    const q = parsedUrl?.searchParams?.get('q') || '';
    const bans = await listBannedUsers(pool, ownerScope, q).catch(() => []);
    return respond(res, 200, { bans });
  }
  if (method === 'POST' && pathname === '/api/panel/bans') {
    const body = await readJsonBody(req);
    const targetId = String(body.userTelegramId ?? '').trim();
    if (targetId && Number(targetId) === Number(auth.userId)) {
      return respond(res, 400, { error: 'You cannot ban your own account.' });
    }
    const ban = await banUser(pool, {
      userTelegramId: targetId,
      ownerScope,
      reason: body.reason,
      expiresAt: body.expiresAt,
      bannedBy: auth.userId,
    });
    return respond(res, 201, { ok: true, ban });
  }
  const banMatch = pathname.match(/^\/api\/panel\/bans\/(\d+)$/);
  if (method === 'DELETE' && banMatch) {
    const ok = await unbanUser(pool, Number(banMatch[1]), ownerScope);
    if (!ok) return respond(res, 404, { error: 'Ban record not found.' });
    return respond(res, 200, { ok: true });
  }

  return false;
}
