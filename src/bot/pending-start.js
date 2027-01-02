// One-time, bounded continuation for a subscription prompt.
export function createPendingStarts({ now = Date.now, ttlMs = 30 * 60_000, limit = 4096 } = {}) {
  const entries = new Map();
  function get(userId) {
    const key = String(userId);
    const entry = entries.get(key);
    if (entry && entry.expiresAt <= now()) { entries.delete(key); return null; }
    return entry || null;
  }
  return {
    get,
    clear(userId) { entries.delete(String(userId)); },
    remember(userId, data) {
      const key = String(userId);
      entries.delete(key);
      if (entries.size >= limit) entries.delete(entries.keys().next().value);
      entries.set(key, { ...data, expiresAt: now() + ttlMs });
    },
    take(userId, messageId, ownerScope = null) {
      const entry = get(userId);
      if (!entry || entry.messageId !== messageId || (entry.ownerScope ?? null) !== ownerScope) return null;
      entries.delete(String(userId));
      return entry;
    },
  };
}
export function readStartPayload(ctx) {
  const match = /^(?:\/start)(?:@\w+)?(?:\s+([\w-]{1,64}))?\s*$/i.exec(ctx.message?.text || '');
  return match ? (match[1] || '') : null;
}
