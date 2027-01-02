export function parseTelegramId(raw) {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) throw new Error('Telegram user ID must be a positive number.');
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Invalid Telegram user ID.');
  return n;
}

export async function isUserBanned(pool, userId, ownerScope = null) {
  if (!pool || pool.isMock || !userId) return null;
  const uid = Number(userId);
  if (!Number.isSafeInteger(uid) || uid <= 0) return null;
  try {
    const hasOwner = ownerScope !== null && ownerScope !== undefined;
    const { rows } = hasOwner
      ? await pool.query(
          `SELECT id, owner_telegram_id, reason, expires_at
           FROM banned_users
           WHERE user_telegram_id = $1
             AND (owner_telegram_id IS NULL OR owner_telegram_id = $2)
             AND (expires_at IS NULL OR expires_at > NOW())
           ORDER BY (owner_telegram_id IS NULL) DESC
           LIMIT 1`,
          [uid, Number(ownerScope)],
        )
      : await pool.query(
          `SELECT id, owner_telegram_id, reason, expires_at
           FROM banned_users
           WHERE user_telegram_id = $1
             AND owner_telegram_id IS NULL
             AND (expires_at IS NULL OR expires_at > NOW())
           LIMIT 1`,
          [uid],
        );
    return rows[0] ?? null;
  } catch (error) {
    if (error?.code === '42P01') return null;
    return null;
  }
}

export async function listBannedUsers(pool, ownerScope = null, search = '') {
  const hasOwner = ownerScope !== null && ownerScope !== undefined;
  const q = String(search ?? '').trim().slice(0, 80);
  const params = hasOwner ? [Number(ownerScope), q] : [q];
  const scopeClause = hasOwner ? 'b.owner_telegram_id = $1' : 'b.owner_telegram_id IS NULL';
  const qParam = hasOwner ? '$2' : '$1';
  const { rows } = await pool.query(
    `SELECT b.id, b.user_telegram_id, b.owner_telegram_id, b.reason, b.expires_at, b.banned_by, b.created_at,
            u.username, u.first_name
     FROM banned_users b
     LEFT JOIN users u ON u.telegram_id = b.user_telegram_id
     WHERE ${scopeClause}
       AND (${qParam} = '' OR POSITION(LOWER(${qParam}) IN LOWER(CONCAT_WS(' ', b.user_telegram_id::text, u.username, u.first_name, b.reason))) > 0)
     ORDER BY b.created_at DESC
     LIMIT 100`,
    params,
  );
  return rows.map((r) => ({
    id: Number(r.id),
    userTelegramId: String(r.user_telegram_id),
    username: r.username ?? null,
    firstName: r.first_name ?? null,
    reason: r.reason ?? null,
    expiresAt: r.expires_at ?? null,
    bannedBy: r.banned_by ? String(r.banned_by) : null,
    createdAt: r.created_at,
    isActive: !r.expires_at || new Date(r.expires_at).getTime() > Date.now(),
  }));
}

export async function banUser(pool, { userTelegramId, ownerScope = null, reason = null, expiresAt = null, bannedBy = null }) {
  const uid = parseTelegramId(userTelegramId);
  const cleanReason = reason ? String(reason).trim().slice(0, 200) : null;
  let expiresDate = null;
  if (expiresAt !== undefined && expiresAt !== null && String(expiresAt).trim() !== '') {
    const parsed = new Date(expiresAt);
    if (Number.isNaN(parsed.getTime())) throw new Error('Invalid expiry date.');
    if (parsed.getTime() <= Date.now()) throw new Error('Ban expiry must be in the future.');
    expiresDate = parsed.toISOString();
  }
  const ownerVal = ownerScope === null || ownerScope === undefined ? null : Number(ownerScope);
  const actorVal = bannedBy !== null && bannedBy !== undefined ? Number(bannedBy) : null;
  const { rows } = await pool.query(
    `INSERT INTO banned_users (user_telegram_id, owner_telegram_id, reason, expires_at, banned_by)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT ((COALESCE(owner_telegram_id, 0)), user_telegram_id)
     DO UPDATE SET reason = EXCLUDED.reason, expires_at = EXCLUDED.expires_at, banned_by = EXCLUDED.banned_by, created_at = NOW()
     RETURNING id, user_telegram_id, reason, expires_at, created_at`,
    [uid, ownerVal, cleanReason, expiresDate, actorVal],
  );
  return rows[0];
}

export async function unbanUser(pool, idOrUserId, ownerScope = null) {
  const num = Number(idOrUserId);
  if (!Number.isSafeInteger(num) || num <= 0) throw new Error('Invalid ban ID.');
  const hasOwner = ownerScope !== null && ownerScope !== undefined;
  const { rowCount } = hasOwner
    ? await pool.query(
        'DELETE FROM banned_users WHERE (id = $1 OR user_telegram_id = $1) AND owner_telegram_id = $2',
        [num, Number(ownerScope)],
      )
    : await pool.query(
        'DELETE FROM banned_users WHERE (id = $1 OR user_telegram_id = $1) AND owner_telegram_id IS NULL',
        [num],
      );
  return rowCount > 0;
}
