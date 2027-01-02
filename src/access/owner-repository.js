export const ROOT_OWNER_ID = 1572773888;

export function parseOwnerTelegramId(raw) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) {
    throw new Error('Owner Telegram ID must be a positive numeric ID.');
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error('Owner Telegram ID must be a valid positive integer.');
  }
  return n;
}

export function normalizeOwnerLabel(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).trim().slice(0, 60);
  return cleaned || null;
}

export function mergeOwnerIds(rootOwnerIds = [], dbOwnerIds = []) {
  const seen = new Set();
  const merged = [];
  for (const raw of [ROOT_OWNER_ID, ...(rootOwnerIds || []), ...(dbOwnerIds || [])]) {
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n <= 0 || seen.has(n)) continue;
    seen.add(n);
    merged.push(n);
  }
  return merged;
}

export function syncLiveAdminIds(liveAdminIds, rootOwnerIds = [], dbOwnerIds = []) {
  const merged = mergeOwnerIds(rootOwnerIds, dbOwnerIds);
  if (Array.isArray(liveAdminIds) && !Object.isFrozen(liveAdminIds)) {
    liveAdminIds.splice(0, liveAdminIds.length, ...merged);
  }
  return merged;
}

function normalizeRootSet(rootOwnerIds = []) {
  const set = new Set([ROOT_OWNER_ID]);
  for (const raw of rootOwnerIds || []) {
    const n = Number(raw);
    if (Number.isSafeInteger(n) && n > 0) set.add(n);
  }
  return set;
}

export async function listPlatformOwners(pool, rootOwnerIds = [ROOT_OWNER_ID]) {
  const rootSet = normalizeRootSet(rootOwnerIds);
  const envIds = [...rootSet].filter((id) => id !== ROOT_OWNER_ID);

  let dbRows = [];
  if (pool && !pool.isMock) {
    try {
      const { rows } = await pool.query(
        `SELECT po.telegram_id, po.label, po.added_by, po.created_at, u.username, u.first_name
         FROM platform_owners po
         LEFT JOIN users u ON u.telegram_id = po.telegram_id
         ORDER BY po.created_at ASC, po.telegram_id ASC`,
      );
      dbRows = rows;
    } catch (error) {
      if (error?.code !== '42P01') throw error;
    }
  }

  const protectedIds = [ROOT_OWNER_ID, ...envIds];
  let userProfiles = new Map();
  if (pool && !pool.isMock && protectedIds.length) {
    try {
      const { rows } = await pool.query(
        `SELECT telegram_id, username, first_name
         FROM users
         WHERE telegram_id = ANY($1::bigint[])`,
        [protectedIds],
      );
      userProfiles = new Map(rows.map((r) => [Number(r.telegram_id), r]));
    } catch {}
  }

  const dbById = new Map(dbRows.map((r) => [Number(r.telegram_id), r]));
  const result = [];

  for (const id of protectedIds) {
    const profile = userProfiles.get(id) ?? dbById.get(id) ?? {};
    const dbMatch = dbById.get(id);
    result.push({
      telegramId: String(id),
      label: dbMatch?.label ?? (id === ROOT_OWNER_ID ? 'Primary Owner' : 'Env Owner'),
      username: profile.username ?? null,
      firstName: profile.first_name ?? null,
      source: id === ROOT_OWNER_ID ? 'root' : 'env',
      protected: true,
      addedBy: dbMatch?.added_by ? String(dbMatch.added_by) : null,
      createdAt: dbMatch?.created_at ?? null,
    });
  }

  for (const row of dbRows) {
    const id = Number(row.telegram_id);
    if (!Number.isSafeInteger(id) || rootSet.has(id)) continue;
    result.push({
      telegramId: String(id),
      label: row.label ?? null,
      username: row.username ?? null,
      firstName: row.first_name ?? null,
      source: 'database',
      protected: false,
      addedBy: row.added_by ? String(row.added_by) : null,
      createdAt: row.created_at ?? null,
    });
  }

  return result;
}

export async function loadPlatformOwnersIntoLiveList(pool, rootOwnerIds, liveAdminIds) {
  let dbOwnerIds = [];
  if (pool && !pool.isMock) {
    try {
      const { rows } = await pool.query('SELECT telegram_id FROM platform_owners ORDER BY created_at ASC');
      dbOwnerIds = rows.map((r) => Number(r.telegram_id)).filter((n) => Number.isSafeInteger(n) && n > 0);
    } catch (error) {
      if (error?.code !== '42P01') throw error;
    }
  }
  return syncLiveAdminIds(liveAdminIds, rootOwnerIds, dbOwnerIds);
}

export async function addPlatformOwner(pool, { telegramId, label = null, addedBy = null, rootOwnerIds = [], liveAdminIds = null }) {
  const id = parseOwnerTelegramId(telegramId);
  const cleanLabel = normalizeOwnerLabel(label);
  const addedByNum = addedBy !== null && addedBy !== undefined ? Number(addedBy) : null;
  const safeAddedBy = Number.isSafeInteger(addedByNum) && addedByNum > 0 ? addedByNum : null;

  await pool.query(
    `INSERT INTO platform_owners (telegram_id, label, added_by)
     VALUES ($1, $2, $3)
     ON CONFLICT (telegram_id) DO UPDATE SET
       label = COALESCE(EXCLUDED.label, platform_owners.label)`,
    [id, cleanLabel, safeAddedBy],
  );

  if (Array.isArray(liveAdminIds)) {
    await loadPlatformOwnersIntoLiveList(pool, rootOwnerIds, liveAdminIds);
  }
  const owners = await listPlatformOwners(pool, rootOwnerIds);
  return {
    owner: owners.find((o) => o.telegramId === String(id)) ?? null,
    owners,
  };
}

export async function updatePlatformOwnerLabel(pool, telegramId, label, rootOwnerIds = []) {
  const id = parseOwnerTelegramId(telegramId);
  const cleanLabel = normalizeOwnerLabel(label);
  const { rowCount } = await pool.query(
    'UPDATE platform_owners SET label = $2 WHERE telegram_id = $1',
    [id, cleanLabel],
  );
  if (!rowCount) {
    return null;
  }
  const owners = await listPlatformOwners(pool, rootOwnerIds);
  return owners.find((o) => o.telegramId === String(id)) ?? null;
}

export async function removePlatformOwner(pool, telegramId, { actorId = null, rootOwnerIds = [], liveAdminIds = null } = {}) {
  const id = parseOwnerTelegramId(telegramId);
  const rootSet = normalizeRootSet(rootOwnerIds);
  if (id === ROOT_OWNER_ID) {
    const err = new Error('The primary root owner cannot be removed.');
    err.statusCode = 403;
    throw err;
  }
  if (rootSet.has(id)) {
    const err = new Error('Owners configured via environment variables (ADMIN_IDS/OWNER_ID) cannot be removed here.');
    err.statusCode = 403;
    throw err;
  }
  if (actorId !== null && actorId !== undefined && Number(actorId) === id) {
    const err = new Error('You cannot remove your own owner access.');
    err.statusCode = 400;
    throw err;
  }

  const { rowCount } = await pool.query(
    'DELETE FROM platform_owners WHERE telegram_id = $1',
    [id],
  );
  if (!rowCount) {
    const err = new Error('Owner not found.');
    err.statusCode = 404;
    throw err;
  }

  if (Array.isArray(liveAdminIds)) {
    await loadPlatformOwnersIntoLiveList(pool, rootOwnerIds, liveAdminIds);
  }
  return listPlatformOwners(pool, rootOwnerIds);
}
