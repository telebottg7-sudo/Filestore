export async function listBroadcastTemplates(pool, ownerScope = null) {
  const hasOwner = ownerScope !== null && ownerScope !== undefined;
  const { rows } = hasOwner
    ? await pool.query(
        'SELECT * FROM broadcast_templates WHERE owner_telegram_id = $1 ORDER BY updated_at DESC LIMIT 50',
        [Number(ownerScope)],
      )
    : await pool.query(
        'SELECT * FROM broadcast_templates WHERE owner_telegram_id IS NULL ORDER BY updated_at DESC LIMIT 50',
      );
  return rows.map((r) => ({
    id: Number(r.id),
    name: r.name,
    messageText: r.message_text,
    buttonText: r.button_text ?? '',
    buttonUrl: r.button_url ?? '',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export async function saveBroadcastTemplate(pool, { ownerScope = null, name, messageText, buttonText = null, buttonUrl = null, createdBy = null }) {
  const cleanName = String(name ?? '').trim().slice(0, 60);
  const cleanText = String(messageText ?? '').trim();
  if (!cleanName) throw new Error('Template name is required.');
  if (!cleanText || cleanText.length > 4000) throw new Error('Template message must be 1–4000 characters.');

  let cleanBtnText = null;
  let cleanBtnUrl = null;
  if (buttonText || buttonUrl) {
    cleanBtnText = String(buttonText || '').trim().slice(0, 64);
    const rawUrl = String(buttonUrl || '').trim();
    if (!cleanBtnText || !rawUrl) throw new Error('Both button label and HTTPS URL are required.');
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') throw new Error('Button URL must start with https://.');
    cleanBtnUrl = parsed.toString();
  }

  const ownerVal = ownerScope === null || ownerScope === undefined ? null : Number(ownerScope);
  const { rows } = await pool.query(
    `INSERT INTO broadcast_templates (owner_telegram_id, name, message_text, button_text, button_url, created_by)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING *`,
    [ownerVal, cleanName, cleanText, cleanBtnText, cleanBtnUrl, createdBy ? Number(createdBy) : null],
  );
  const r = rows[0];
  return {
    id: Number(r.id),
    name: r.name,
    messageText: r.message_text,
    buttonText: r.button_text ?? '',
    buttonUrl: r.button_url ?? '',
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

export async function deleteBroadcastTemplate(pool, id, ownerScope = null) {
  const numId = Number(id);
  if (!Number.isSafeInteger(numId) || numId <= 0) throw new Error('Invalid template ID.');
  const hasOwner = ownerScope !== null && ownerScope !== undefined;
  const { rowCount } = hasOwner
    ? await pool.query('DELETE FROM broadcast_templates WHERE id = $1 AND owner_telegram_id = $2', [numId, Number(ownerScope)])
    : await pool.query('DELETE FROM broadcast_templates WHERE id = $1 AND owner_telegram_id IS NULL', [numId]);
  return rowCount > 0;
}

export async function getBroadcastDeliveryReport(pool, broadcastId, ownerScope = null) {
  const id = Number(broadcastId);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid broadcast ID.');
  const hasOwner = ownerScope !== null && ownerScope !== undefined;
  const bRes = hasOwner
    ? await pool.query('SELECT * FROM creator_broadcasts WHERE id = $1 AND owner_telegram_id = $2 LIMIT 1', [id, Number(ownerScope)])
    : await pool.query('SELECT * FROM creator_broadcasts WHERE id = $1 LIMIT 1', [id]);
  const b = bRes.rows[0];
  if (!b) return null;

  const statsRes = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
       COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
       COUNT(*) FILTER (WHERE status = 'sending')::int AS sending,
       COUNT(*) FILTER (WHERE status = 'skipped')::int AS skipped,
       COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
       COUNT(*) FILTER (WHERE status = 'failed' AND error_code = '403')::int AS blocked
     FROM creator_broadcast_recipients
     WHERE broadcast_id = $1`,
    [id],
  );
  const s = statsRes.rows[0] || {};
  const errRes = await pool.query(
    `SELECT COALESCE(NULLIF(error_code, ''), 'unknown') AS code, COUNT(*)::int AS count
     FROM creator_broadcast_recipients
     WHERE broadcast_id = $1 AND status = 'failed'
     GROUP BY 1
     ORDER BY count DESC
     LIMIT 8`,
    [id],
  );
  return {
    id: Number(b.id),
    status: b.status,
    totalRecipients: Number(b.total_recipients || 0),
    scheduledAt: b.scheduled_at ?? null,
    startedAt: b.started_at ?? null,
    completedAt: b.completed_at ?? null,
    sent: Number(s.sent || 0),
    pending: Number(s.pending || 0),
    sending: Number(s.sending || 0),
    skipped: Number(s.skipped || 0),
    failed: Number(s.failed || 0),
    blocked: Number(s.blocked || 0),
    errors: errRes.rows.map((r) => ({ code: String(r.code), count: Number(r.count) })),
  };
}
