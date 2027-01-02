import {
  createDatabaseBackup,
  getDatabaseBackupSummary,
  generateDatabaseGuideMarkdown,
} from '../../database/backup.js';

function sendFileAttachment(res, { buffer, filename, contentType }) {
  const safeFilename = String(filename || 'download.txt').replace(/[^a-zA-Z0-9._-]/g, '_');
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${safeFilename}"`,
    'Content-Length': String(buffer.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(buffer);
}

export async function handleOwnerBackupRoutes({ res, method, pathname, auth, pool, sendJson }) {
  if (!pathname.startsWith('/api/panel/owner/backup')) return false;
  if (!auth?.isOwner) {
    sendJson(res, 403, { error: 'Restricted to the platform owner.' });
    return true;
  }

  if (method === 'GET' && pathname === '/api/panel/owner/backup/summary') {
    const summary = await getDatabaseBackupSummary(pool);
    sendJson(res, 200, summary);
    return true;
  }

  if (method === 'GET' && pathname === '/api/panel/owner/backup/database') {
    const backup = await createDatabaseBackup(pool);
    sendFileAttachment(res, {
      buffer: backup.contentBuffer,
      filename: backup.filename,
      contentType: 'application/sql; charset=utf-8',
    });
    return true;
  }

  if (method === 'GET' && pathname === '/api/panel/owner/backup/guide') {
    const summary = await getDatabaseBackupSummary(pool).catch(() => null);
    const guide = generateDatabaseGuideMarkdown({
      stats: summary,
      generatedAt: summary?.generatedAt || new Date().toISOString(),
    });
    sendFileAttachment(res, {
      buffer: Buffer.from(guide, 'utf8'),
      filename: 'FILESTORE_DATABASE_GUIDE.md',
      contentType: 'text/markdown; charset=utf-8',
    });
    return true;
  }

  return false;
}
