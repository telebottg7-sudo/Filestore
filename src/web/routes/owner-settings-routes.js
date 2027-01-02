// Platform-owner settings API routes.
export async function handleOwnerSettingsRoutes({ req, res, method, pathname, auth, pool, config, sendJson, readJsonBody, getBotSlotSettings, setBotSlotSettings, listOwnerReferrals, setReferralSettings, getOwnerPlatformFeeSummary, setPlatformFeeSettings, parseMinorAmount, ROOT_OWNER_ID, listPlatformOwners, addPlatformOwner, updatePlatformOwnerLabel, removePlatformOwner }) {
  const respond = (...args) => { sendJson(...args); return true; };
        if (method === 'GET' && pathname === '/api/panel/owner/bot-slot-settings') {
          const settings = await getBotSlotSettings(pool);
          return respond(res, 200, { settings });
        }
  
        if (method === 'POST' && pathname === '/api/panel/owner/bot-slot-settings') {
          const body = await readJsonBody(req);
          const priceMinor = body.priceMinor !== undefined && body.priceMinor !== null && body.priceMinor !== ''
            ? Number(body.priceMinor)
            : parseMinorAmount(body.price, { allowZero: false });
          const starsPrice = body.starsPrice === undefined
            ? undefined
            : (body.starsPrice === null || String(body.starsPrice).trim() === '' || Number(body.starsPrice) === 0
                ? null
                : Number(body.starsPrice));
          const settings = await setBotSlotSettings(pool, { priceMinor, starsPrice }, auth.userId);
          return respond(res, 200, { ok: true, settings });
        }
  
        if (method === 'GET' && pathname === '/api/panel/owner/referrals') {
          const data = await listOwnerReferrals(pool, 50);
          return respond(res, 200, data);
        }
  
        if (method === 'POST' && pathname === '/api/panel/owner/referral-settings') {
          const body = await readJsonBody(req);
          const enabled = body.enabled === undefined
            ? undefined
            : (typeof body.enabled === 'string' ? body.enabled === 'true' : Boolean(body.enabled));
          const rewardMinor = body.rewardMinor !== undefined && body.rewardMinor !== null && body.rewardMinor !== ''
            ? Number(body.rewardMinor)
            : parseMinorAmount(body.reward ?? body.price, { allowZero: true });
          const settings = await setReferralSettings(pool, { enabled, rewardMinor, referralsPerReward: body.referralsPerReward }, auth.userId);
          return respond(res, 200, { ok: true, settings });
        }
  
        if (method === 'GET' && pathname === '/api/panel/owner/fees') {
          const data = await getOwnerPlatformFeeSummary(pool, 30);
          return respond(res, 200, data);
        }
  
        if (method === 'POST' && pathname === '/api/panel/owner/fee-settings') {
          const body = await readJsonBody(req);
          const enabled = body.enabled === undefined
            ? undefined
            : (typeof body.enabled === 'string' ? body.enabled === 'true' : Boolean(body.enabled));
          const settings = await setPlatformFeeSettings(
            pool,
            {
              enabled,
              paidLinkFeeBps: body.paidLinkFeeBps,
              premiumFeeBps: body.premiumFeeBps,
              paidLinkFeePercent: body.paidLinkFeePercent,
              premiumFeePercent: body.premiumFeePercent,
            },
            auth.userId,
          );
          return respond(res, 200, { ok: true, settings });
        }

        const rootOwnerIds = Array.isArray(config?.rootOwnerIds) ? config.rootOwnerIds : [ROOT_OWNER_ID];
        const liveAdminIds = Array.isArray(config?.adminIds) ? config.adminIds : null;

        if (method === 'GET' && pathname === '/api/panel/owner/owners') {
          if (typeof listPlatformOwners !== 'function') {
            return respond(res, 501, { error: 'Owner management is unavailable.' });
          }
          const owners = await listPlatformOwners(pool, rootOwnerIds);
          return respond(res, 200, {
            owners,
            rootOwnerId: String(ROOT_OWNER_ID),
            currentUserId: String(auth.userId),
          });
        }

        if (method === 'POST' && pathname === '/api/panel/owner/owners') {
          if (typeof addPlatformOwner !== 'function') {
            return respond(res, 501, { error: 'Owner management is unavailable.' });
          }
          const body = await readJsonBody(req);
          const result = await addPlatformOwner(pool, {
            telegramId: body.telegramId,
            label: body.label,
            addedBy: auth.userId,
            rootOwnerIds,
            liveAdminIds,
          });
          return respond(res, 201, { ok: true, ...result, rootOwnerId: String(ROOT_OWNER_ID), currentUserId: String(auth.userId) });
        }

        const ownerMatch = pathname.match(/^\/api\/panel\/owner\/owners\/(\d+)$/);
        if (ownerMatch) {
          const targetId = ownerMatch[1];
          if (method === 'PATCH') {
            if (typeof updatePlatformOwnerLabel !== 'function') {
              return respond(res, 501, { error: 'Owner management is unavailable.' });
            }
            const body = await readJsonBody(req);
            const updated = await updatePlatformOwnerLabel(pool, targetId, body.label, rootOwnerIds);
            if (!updated) return respond(res, 404, { error: 'Owner not found in co-owner list.' });
            return respond(res, 200, { ok: true, owner: updated });
          }
          if (method === 'DELETE') {
            if (typeof removePlatformOwner !== 'function') {
              return respond(res, 501, { error: 'Owner management is unavailable.' });
            }
            const owners = await removePlatformOwner(pool, targetId, {
              actorId: auth.userId,
              rootOwnerIds,
              liveAdminIds,
            });
            return respond(res, 200, { ok: true, owners, rootOwnerId: String(ROOT_OWNER_ID), currentUserId: String(auth.userId) });
          }
        }
  return false;
}
