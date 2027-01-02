import 'dotenv/config';
import { z } from 'zod';
import { selectDatabase } from '../database/backup-config.js';
import { getMainBotToken, getOwnerIds, getHttpPort, getPublicAppUrl } from './env-names.js';
import { normalizeSecret } from '../utils/validation.js';
import { ROOT_OWNER_ID, mergeOwnerIds } from '../access/owner-repository.js';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  MAIN_BOT_TOKEN: z.string().trim().min(1, 'MAIN_BOT_TOKEN is required'),
  DELIVERY_BOT_TOKEN: z.string().trim().optional().default(''),
  DATABASE_URL: z.string().trim().min(1, 'DATABASE_URL is required'),
  TOKEN_ENCRYPTION_KEY: z.string().trim().optional().default(''),
  ADMIN_IDS: z.string().trim().optional().default(''),
});

function parseAdminIds(value) {
  if (!value) return [];
  const parsed = value.split(',').map((item) => item.trim()).filter(Boolean).map((id) => {
    if (!/^\d+$/.test(id)) throw new Error('ADMIN_IDS must be comma-separated numeric Telegram user IDs');
    const n = Number(id);
    if (!Number.isSafeInteger(n)) throw new Error('ADMIN_IDS contains an invalid Telegram user ID');
    return n;
  });
  return [...new Set(parsed)];
}

export function loadConfig(source = process.env) {
  const selected = selectDatabase(source);
  const result = envSchema.safeParse({ ...source, MAIN_BOT_TOKEN: getMainBotToken(source), ADMIN_IDS: getOwnerIds(source), DATABASE_URL: selected.databaseUrl });
  if (!result.success) {
    const details = result.error.issues.map((issue) => `- ${issue.path.join('.') || 'config'}: ${issue.message}`).join('\n');
    throw new Error(`Invalid FileStore configuration:\n${details}`);
  }
  const value = result.data;
  const mainBotToken = normalizeSecret(value.MAIN_BOT_TOKEN);
  if (!mainBotToken) {
    throw new Error('Invalid FileStore configuration:\n- MAIN_BOT_TOKEN: MAIN_BOT_TOKEN is required');
  }
  const adminIds = parseAdminIds(value.ADMIN_IDS);
  if (adminIds.length === 0) throw new Error('ADMIN_IDS must contain at least one Telegram administrator ID');
  return Object.freeze({
    nodeEnv: value.NODE_ENV,
    logLevel: value.LOG_LEVEL,
    mainBotToken,
    deliveryBotToken: normalizeSecret(value.DELIVERY_BOT_TOKEN),
    databaseUrl: value.DATABASE_URL,
    activeDatabase: selected.activeDatabase,
    tokenEncryptionKey: normalizeSecret(value.TOKEN_ENCRYPTION_KEY),
    adminIds: Object.freeze(adminIds),
  });
}

const databaseOnlySchema = z.object({
  DATABASE_URL: z.string().trim().min(1, 'DATABASE_URL is required'),
});

export function loadDatabaseConfig(source = process.env) {
  const selected = selectDatabase(source);
  const result = databaseOnlySchema.safeParse({ ...source, DATABASE_URL: selected.databaseUrl });
  if (!result.success) {
    const details = result.error.issues.map((issue) => `- ${issue.path.join('.') || 'config'}: ${issue.message}`).join('\n');
    throw new Error(`Invalid FileStore database configuration:\n${details}`);
  }
  return Object.freeze({ databaseUrl: result.data.DATABASE_URL, activeDatabase: selected.activeDatabase });
}

export function loadRuntimeConfig(source = process.env) {
  const port = getHttpPort(source);
  const ecoMode = !['false','0','off'].includes(String(source.DATABASE_ECO_MODE ?? 'true').toLowerCase().trim());
  const ecoMaintenanceMinutes = Math.max(10, Math.min(120, Number(source.DATABASE_ECO_INTERVAL_MINUTES) || 30));
  const runtimeSqlitePath = String(source.RUNTIME_SQLITE_PATH ?? './data/filestore-runtime.sqlite').trim();
  const appUrl = getPublicAppUrl(source);
  try {
    const ownerSource = getOwnerIds(source) || String(ROOT_OWNER_ID);
    const strict = loadConfig({ ...source, ADMIN_IDS: ownerSource });
    const rootOwnerIds = Object.freeze(mergeOwnerIds(strict.adminIds));
    const liveAdminIds = [...rootOwnerIds];
    return Object.freeze({
      ...strict,
      rootOwnerIds,
      adminIds: liveAdminIds,
      port,
      appUrl,
      ecoMode,
      ecoMaintenanceMinutes,
      runtimeSqlitePath,
      previewMode: false,
      missingEnv: Object.freeze([]),
    });
  } catch {
    const mainBotToken = normalizeSecret(getMainBotToken(source));
    let selected = { databaseUrl:'', activeDatabase:'invalid' };
    try { selected = selectDatabase(source); } catch {}
    const missingEnv = [];
    if (!mainBotToken) missingEnv.push('MAIN_BOT_TOKEN');
    if (!selected.databaseUrl) missingEnv.push(selected.activeDatabase==='standby'?'STANDBY_DATABASE_URL':'DATABASE_URL');
    const nodeEnv = ['development', 'test', 'production'].includes(source.NODE_ENV) ? source.NODE_ENV : 'development';
    const logLevel = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'].includes(source.LOG_LEVEL) ? source.LOG_LEVEL : 'info';
    let parsedEnvAdmins = [];
    try { parsedEnvAdmins = parseAdminIds(getOwnerIds(source)); } catch {}
    const rootOwnerIds = Object.freeze(mergeOwnerIds(parsedEnvAdmins));
    const liveAdminIds = [...rootOwnerIds];
    return Object.freeze({
      nodeEnv,
      logLevel,
      port,
      appUrl,
      ecoMode, ecoMaintenanceMinutes, runtimeSqlitePath,
      mainBotToken,
      deliveryBotToken: normalizeSecret(source.DELIVERY_BOT_TOKEN),
      databaseUrl: selected.databaseUrl,
      activeDatabase: selected.activeDatabase,
      tokenEncryptionKey: normalizeSecret(source.TOKEN_ENCRYPTION_KEY),
      rootOwnerIds,
      adminIds: liveAdminIds,
      previewMode: true,
      missingEnv: Object.freeze(missingEnv),
    });
  }
}
