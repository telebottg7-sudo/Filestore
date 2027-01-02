import { hkdfSync } from 'node:crypto';
import { getMainBotToken } from '../config/env-names.js';
import { normalizeSecret } from '../utils/validation.js';

const value = (source, key) => String(source[key] ?? '').trim();

export function databaseIdentity(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('Invalid PostgreSQL connection URL.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !url.pathname || url.pathname === '/') {
    throw new Error('Invalid PostgreSQL connection URL.');
  }
  // Neon direct and pooled endpoints refer to the same database.
  const host = url.hostname.toLowerCase().replace(/-pooler(?=\.)/, '');
  return host + ':' + (url.port || '5432') + '/' + decodeURIComponent(url.pathname.slice(1));
}

export function selectDatabase(source = process.env) {
  const activeDatabase = (value(source, 'DATABASE_ACTIVE') || 'primary').toLowerCase();
  if (!['primary', 'standby'].includes(activeDatabase)) throw new Error('DATABASE_ACTIVE must be primary or standby.');
  const primaryUrl = value(source, 'DATABASE_URL');
  const standbyUrl = value(source, 'STANDBY_DATABASE_URL') || value(source, 'BACKUP_DATABASE_URL');
  if (standbyUrl && primaryUrl && databaseIdentity(primaryUrl) === databaseIdentity(standbyUrl)) {
    throw new Error('Primary and standby databases must be different.');
  }
  const databaseUrl = activeDatabase === 'standby' ? standbyUrl : primaryUrl;
  if (activeDatabase === 'standby' && !databaseUrl) throw new Error('BACKUP_DATABASE_URL (or STANDBY_DATABASE_URL) is required in standby mode.');
  return { activeDatabase, databaseUrl, primaryUrl, standbyUrl };
}

export function parseBackupKey(raw) {
  const key = String(raw ?? '').trim();
  if (!/^[a-f0-9]{64}$/i.test(key)) throw new Error('BACKUP_ENCRYPTION_KEY must be exactly 64 hexadecimal characters.');
  return Buffer.from(key, 'hex');
}

// A stable, domain-separated key for four-field deployments. A separately
// configured backup key always wins, preserving existing manifests.
export function deriveBackupKey(token) {
  const normalized=normalizeSecret(token);
  if(!/^\d{5,16}:[A-Za-z0-9_-]{20,}$/.test(normalized))return null;
  return Buffer.from(hkdfSync('sha256',Buffer.from(normalized),Buffer.from('filestore-backup-v1'),Buffer.from('postgres-archive-encryption'),32));
}

// Neon exposes a corresponding direct hostname for its pooler endpoint.
export function directBackupUrl(raw) {
  if(!raw)return raw;
  const url=new URL(raw);
  if(/^ep-[a-z0-9-]+-pooler\.[a-z0-9.-]+\.neon\.tech$/i.test(url.hostname)){
    url.hostname=url.hostname.replace(/-pooler(?=\.)/,'');
    return url.toString();
  }
  return raw;
}
export function loadBackupConfig(source = process.env) {
  const db = selectDatabase(source);
  const chatId = value(source, 'BACKUP_CHAT_ID');
  const keyText = value(source, 'BACKUP_ENCRYPTION_KEY');
  if (chatId && !/^-100\d+$/.test(chatId)) throw new Error('BACKUP_CHAT_ID must be a private Telegram channel ID.');
  const key = keyText ? parseBackupKey(keyText) : deriveBackupKey(getMainBotToken(source));
  const keyMode = keyText ? 'configured' : key ? 'bot-token' : null;
  if (chatId && !key) throw new Error('A valid main bot token or BACKUP_ENCRYPTION_KEY is required for Telegram backup.');
  const backupUrl = (db.activeDatabase === 'standby' ? value(source, 'STANDBY_DATABASE_DIRECT_URL') : value(source, 'DATABASE_BACKUP_URL')) || directBackupUrl(db.databaseUrl);
  const restoreUrl = value(source, 'STANDBY_DATABASE_DIRECT_URL') || directBackupUrl(db.standbyUrl);
  if (backupUrl && db.databaseUrl && databaseIdentity(backupUrl) !== databaseIdentity(db.databaseUrl)) throw new Error('Backup URL does not match the active database.');
  if (restoreUrl && (!db.standbyUrl || databaseIdentity(restoreUrl) !== databaseIdentity(db.standbyUrl))) throw new Error('Standby direct URL does not match the configured backup database.');
  const configuredHours = Number(value(source, 'DATABASE_BACKUP_INTERVAL_HOURS') || 24);
  if (!Number.isInteger(configuredHours) || configuredHours < 1 || configuredHours > 168) throw new Error('DATABASE_BACKUP_INTERVAL_HOURS must be an integer from 1 to 168.');
  return { ...db, enabled: Boolean(chatId && key), chatId, key, keyMode, backupUrl, restoreUrl,
    intervalMs: configuredHours * 3_600_000,
    catalogPath: value(source, 'DATABASE_BACKUP_CATALOG') || './data/database-backups.json',
  };
}
