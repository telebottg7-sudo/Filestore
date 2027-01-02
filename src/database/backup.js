import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');
const SAFE_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;
const BATCH_INSERT_SIZE = 100;
const LARGE_ROW_THRESHOLD_BYTES = 16 * 1024;

export function assertSafeIdentifier(name) {
  const str = String(name ?? '');
  if (!SAFE_IDENT_RE.test(str)) {
    throw new Error(`Unsafe SQL identifier: ${str}`);
  }
  return str;
}

export function quoteIdent(name) {
  const safe = assertSafeIdentifier(name);
  return `"${safe.replace(/"/g, '""')}"`;
}

export function formatSqlString(value) {
  const cleaned = String(value).replace(/\0/g, '');
  if (/[\r\n\t\\]/.test(cleaned)) {
    const escaped = cleaned
      .replace(/\\/g, '\\\\')
      .replace(/'/g, "''")
      .replace(/\r/g, '\\r')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t');
    return `E'${escaped}'`;
  }
  return `'${cleaned.replace(/'/g, "''")}'`;
}

function formatPgArrayElement(el, baseUdtName) {
  if (el === null || el === undefined) return 'NULL';
  if (typeof el === 'boolean') return el ? 'TRUE' : 'FALSE';
  if (typeof el === 'number') return Number.isFinite(el) ? String(el) : 'NULL';
  if (typeof el === 'bigint') return el.toString();
  if (el instanceof Date) return `${formatSqlString(el.toISOString())}::timestamptz`;
  if (Buffer.isBuffer(el)) return `decode('${el.toString('hex')}', 'hex')`;
  if (typeof el === 'object') return formatSqlString(JSON.stringify(el));
  if (baseUdtName === 'int2' || baseUdtName === 'int4' || baseUdtName === 'int8' || baseUdtName === 'float4' || baseUdtName === 'float8' || baseUdtName === 'numeric') {
    const numStr = String(el).trim();
    if (/^-?\d+(?:\.\d+)?$/.test(numStr)) return numStr;
  }
  return formatSqlString(String(el));
}

export function formatSqlValue(value, colMeta = {}) {
  if (value === null || value === undefined) return 'NULL';

  const dataType = String(colMeta.data_type || '').toLowerCase();
  const udtName = String(colMeta.udt_name || '').toLowerCase();

  if (Buffer.isBuffer(value) || udtName === 'bytea') {
    const buf = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
    return `decode('${buf.toString('hex')}', 'hex')`;
  }

  if (dataType === 'json' || dataType === 'jsonb' || udtName === 'json' || udtName === 'jsonb') {
    const jsonText = typeof value === 'string' ? value : JSON.stringify(value);
    const cast = udtName === 'json' ? '::json' : '::jsonb';
    return `${formatSqlString(jsonText)}${cast}`;
  }

  if (dataType === 'array' || udtName.startsWith('_')) {
    const baseType = udtName.startsWith('_') ? udtName.slice(1) : 'text';
    const castType = SAFE_IDENT_RE.test(baseType) ? `${baseType}[]` : 'text[]';
    if (Array.isArray(value)) {
      if (value.length === 0) return `'{}'::${castType}`;
      return `ARRAY[${value.map((el) => formatPgArrayElement(el, baseType)).join(', ')}]::${castType}`;
    }
    return `${formatSqlString(String(value))}::${castType}`;
  }

  if (value instanceof Date) {
    return `${formatSqlString(value.toISOString())}::timestamptz`;
  }

  if (typeof value === 'boolean') {
    return value ? 'TRUE' : 'FALSE';
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'NULL';
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  return formatSqlString(String(value));
}

export function orderTablesTopologically(tableNames, foreignKeys = []) {
  const uniqueTables = [...new Set(tableNames)].sort((a, b) => a.localeCompare(b, 'en'));
  const tableSet = new Set(uniqueTables);
  const deps = new Map(uniqueTables.map((t) => [t, new Set()]));
  const dependents = new Map(uniqueTables.map((t) => [t, new Set()]));

  for (const fk of foreignKeys) {
    const child = fk.child_table;
    const parent = fk.parent_table;
    if (!child || !parent || child === parent) continue;
    if (!tableSet.has(child) || !tableSet.has(parent)) continue;
    if (!deps.get(child).has(parent)) {
      deps.get(child).add(parent);
      dependents.get(parent).add(child);
    }
  }

  const ordered = [];
  const remaining = new Set(uniqueTables);

  while (remaining.size > 0) {
    const ready = [...remaining]
      .filter((t) => deps.get(t).size === 0)
      .sort((a, b) => a.localeCompare(b, 'en'));

    // If a cycle exists, pick deterministically by name so we always terminate.
    const next = ready[0] || [...remaining].sort((a, b) => a.localeCompare(b, 'en'))[0];
    ordered.push(next);
    remaining.delete(next);

    for (const depChild of dependents.get(next)) {
      deps.get(depChild).delete(next);
    }
  }

  return ordered;
}

async function loadMigrationScripts() {
  const entries = await readdir(MIGRATIONS_DIR);
  const files = entries
    .filter((name) => /^\d+_[a-z0-9_]+\.sql$/.test(name))
    .sort((a, b) => a.localeCompare(b, 'en'));

  const scripts = [];
  for (const filename of files) {
    const sql = await readFile(path.join(MIGRATIONS_DIR, filename), 'utf8');
    scripts.push({ filename, sql: sql.trim() });
  }
  return scripts;
}

export function buildBackupTimestamp(date = new Date()) {
  const iso = date.toISOString(); // 2026-11-27T06:40:12.345Z
  return iso.slice(0, 19).replace(/[-:]/g, '').replace('T', '-'); // 20261127-064012
}

async function runInsideReadSnapshot(pool, fn) {
  if (typeof pool?.connect === 'function') {
    const client = await pool.connect();
    let inTx = false;
    try {
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      inTx = true;
      const result = await fn(client);
      await client.query('COMMIT');
      inTx = false;
      return result;
    } catch (error) {
      if (inTx) {
        try { await client.query('ROLLBACK'); } catch {}
      }
      throw error;
    } finally {
      client.release();
    }
  }
  return fn(pool);
}

export async function getDatabaseBackupSummary(pool) {
  return runInsideReadSnapshot(pool, async (client) => {
    const tablesRes = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name ASC`,
    );

    const tables = [];
    let totalRows = 0;
    for (const row of tablesRes.rows) {
      const tableName = assertSafeIdentifier(row.table_name);
      const countRes = await client.query(`SELECT COUNT(*)::bigint AS total FROM ${quoteIdent(tableName)}`);
      const rowCount = Number(countRes.rows[0]?.total ?? 0);
      totalRows += rowCount;
      tables.push({ name: tableName, rowCount });
    }

    return {
      generatedAt: new Date().toISOString(),
      tableCount: tables.length,
      totalRows,
      tables,
    };
  });
}

export async function createDatabaseBackup(pool, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const generatedAt = now.toISOString();
  const stamp = buildBackupTimestamp(now);
  const filename = `filestore-db-backup-${stamp}.sql`;
  const migrations = await loadMigrationScripts();

  const snapshot = await runInsideReadSnapshot(pool, async (client) => {
    const tablesRes = await client.query(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       ORDER BY table_name ASC`,
    );
    const rawTableNames = tablesRes.rows.map((r) => assertSafeIdentifier(r.table_name));

    const fkRes = await client.query(
      `SELECT tc.table_name AS child_table,
              ccu.table_name AS parent_table
       FROM information_schema.table_constraints tc
       JOIN information_schema.constraint_column_usage ccu
         ON tc.constraint_name = ccu.constraint_name
        AND tc.table_schema = ccu.table_schema
       WHERE tc.constraint_type = 'FOREIGN KEY'
         AND tc.table_schema = 'public'`,
    );

    const orderedTables = orderTablesTopologically(rawTableNames, fkRes.rows);

    const colsRes = await client.query(
      `SELECT table_name, column_name, data_type, udt_name, column_default, ordinal_position
       FROM information_schema.columns
       WHERE table_schema = 'public'
       ORDER BY table_name ASC, ordinal_position ASC`,
    );

    const columnsByTable = new Map();
    for (const col of colsRes.rows) {
      const tName = assertSafeIdentifier(col.table_name);
      assertSafeIdentifier(col.column_name);
      if (!columnsByTable.has(tName)) columnsByTable.set(tName, []);
      columnsByTable.get(tName).push(col);
    }

    const pkRes = await client.query(
      `SELECT kcu.table_name, kcu.column_name, kcu.ordinal_position
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
       WHERE tc.constraint_type = 'PRIMARY KEY'
         AND tc.table_schema = 'public'
       ORDER BY kcu.table_name ASC, kcu.ordinal_position ASC`,
    );

    const pkByTable = new Map();
    for (const pk of pkRes.rows) {
      const tName = assertSafeIdentifier(pk.table_name);
      const cName = assertSafeIdentifier(pk.column_name);
      if (!pkByTable.has(tName)) pkByTable.set(tName, []);
      pkByTable.get(tName).push(cName);
    }

    const tableData = [];
    let totalRows = 0;

    for (const tableName of orderedTables) {
      const cols = columnsByTable.get(tableName) || [];
      if (cols.length === 0) {
        tableData.push({ tableName, cols: [], rows: [] });
        continue;
      }
      const pkCols = pkByTable.get(tableName) || [];
      const orderByClause = pkCols.length > 0
        ? ` ORDER BY ${pkCols.map((c) => `${quoteIdent(c)} ASC`).join(', ')}`
        : '';
      const selectCols = cols.map((c) => quoteIdent(c.column_name)).join(', ');
      const dataRes = await client.query(`SELECT ${selectCols} FROM ${quoteIdent(tableName)}${orderByClause}`);
      totalRows += dataRes.rows.length;
      tableData.push({ tableName, cols, rows: dataRes.rows });
    }

    return { orderedTables, tableData, totalRows };
  });

  const chunks = [];
  chunks.push([
    '-- ============================================================================',
    '-- FileStore PostgreSQL Full Database Backup',
    `-- Generated At (UTC): ${generatedAt}`,
    `-- Tables: ${snapshot.orderedTables.length} | Total Rows: ${snapshot.totalRows} | Migrations: ${migrations.length}`,
    '-- Restore: psql "$NEW_DATABASE_URL" -v ON_ERROR_STOP=1 -f ' + filename,
    '-- Note: Keep your TOKEN_ENCRYPTION_KEY env var safe to decrypt stored tokens/secrets.',
    '-- ============================================================================',
    '',
    'BEGIN;',
    'SET statement_timeout = 0;',
    'SET lock_timeout = 0;',
    "SET client_encoding = 'UTF8';",
    'SET standard_conforming_strings = on;',
    '',
    '-- Clear any pre-existing rows before replaying idempotent schema migrations',
    'DO $$',
    'DECLARE',
    '  r RECORD;',
    'BEGIN',
    '  FOR r IN (',
    "    SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    '  ) LOOP',
    "    EXECUTE 'TRUNCATE TABLE ' || quote_ident(r.tablename) || ' RESTART IDENTITY CASCADE';",
    '  END LOOP;',
    'END $$;',
    '',
    '-- ----------------------------------------------------------------------------',
    '-- 1. Schema DDL (from FileStore migrations)',
    '-- ----------------------------------------------------------------------------',
    'CREATE TABLE IF NOT EXISTS schema_migrations (',
    '  version TEXT PRIMARY KEY,',
    '  checksum TEXT NOT NULL,',
    '  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()',
    ');',
    '',
  ].join('\n'));

  for (const migration of migrations) {
    chunks.push(`-- Migration: ${migration.filename}\n${migration.sql}\n`);
  }

  if (snapshot.orderedTables.length > 0) {
    const truncateList = snapshot.orderedTables.map((t) => quoteIdent(t)).join(', ');
    chunks.push([
      '-- ----------------------------------------------------------------------------',
      '-- 2. Reset existing rows before importing snapshot (preserves exact IDs)',
      '-- ----------------------------------------------------------------------------',
      `TRUNCATE TABLE ${truncateList} RESTART IDENTITY CASCADE;`,
      '',
      '-- ----------------------------------------------------------------------------',
      '-- 3. Table Data (ordered parent -> child for foreign-key safety)',
      '-- ----------------------------------------------------------------------------',
      '',
    ].join('\n'));
  }

  const tableStats = [];
  const sequenceResets = [];

  for (const { tableName, cols, rows } of snapshot.tableData) {
    tableStats.push({ name: tableName, rowCount: rows.length });
    chunks.push(`-- Table: ${tableName} (${rows.length} rows)`);

    for (const col of cols) {
      if (typeof col.column_default === 'string' && col.column_default.startsWith('nextval(')) {
        sequenceResets.push({ tableName, columnName: col.column_name });
      }
    }

    if (rows.length === 0 || cols.length === 0) {
      chunks.push('');
      continue;
    }

    const colNamesSql = cols.map((c) => quoteIdent(c.column_name)).join(', ');
    const insertPrefix = `INSERT INTO ${quoteIdent(tableName)} (${colNamesSql}) VALUES\n`;
    let batch = [];
    let batchBytes = 0;

    for (const row of rows) {
      const valuesSql = `(${cols.map((c) => formatSqlValue(row[c.column_name], c)).join(', ')})`;
      if (batch.length > 0 && (batch.length >= BATCH_INSERT_SIZE || batchBytes + valuesSql.length > LARGE_ROW_THRESHOLD_BYTES)) {
        chunks.push(`${insertPrefix}  ${batch.join(',\n  ')};`);
        batch = [];
        batchBytes = 0;
      }
      batch.push(valuesSql);
      batchBytes += valuesSql.length;
    }
    if (batch.length > 0) {
      chunks.push(`${insertPrefix}  ${batch.join(',\n  ')};`);
    }
    chunks.push('');
  }

  if (sequenceResets.length > 0) {
    chunks.push('-- ----------------------------------------------------------------------------');
    chunks.push('-- 4. Synchronize SERIAL / BIGSERIAL sequences');
    chunks.push('-- ----------------------------------------------------------------------------');
    for (const seq of sequenceResets) {
      const qTable = quoteIdent(seq.tableName);
      const qCol = quoteIdent(seq.columnName);
      const litTable = formatSqlString(seq.tableName);
      const litCol = formatSqlString(seq.columnName);
      chunks.push(
        `SELECT setval(pg_get_serial_sequence(${litTable}, ${litCol}), COALESCE((SELECT MAX(${qCol}) FROM ${qTable}), 1), (SELECT EXISTS(SELECT 1 FROM ${qTable}))) WHERE pg_get_serial_sequence(${litTable}, ${litCol}) IS NOT NULL;`,
      );
    }
    chunks.push('');
  }

  chunks.push('COMMIT;\n');

  const sql = chunks.join('\n');
  const contentBuffer = Buffer.from(sql, 'utf8');

  return {
    filename,
    sql,
    contentBuffer,
    tableCount: snapshot.orderedTables.length,
    rowCount: snapshot.totalRows,
    byteSize: contentBuffer.length,
    generatedAt,
    tableStats,
    toGzipBuffer() {
      return gzipSync(contentBuffer, { level: 6 });
    },
  };
}

export function formatBytesCompact(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function generateDatabaseGuideMarkdown({ stats = null, generatedAt = new Date().toISOString() } = {}) {
  const rowCountMap = new Map((stats?.tableStats || stats?.tables || []).map((t) => [t.name, t.rowCount]));
  const hasLiveCounts = rowCountMap.size > 0;
  const totalTables = stats?.tableCount ?? rowCountMap.size ?? 48;
  const totalRows = stats?.rowCount ?? stats?.totalRows ?? null;
  const countTag = (name) => (hasLiveCounts && rowCountMap.has(name) ? ` — **${rowCountMap.get(name)} rows**` : '');

  return `# FileStore Database Architecture, Schema & Restore Guide

- **Generated (UTC):** \`${generatedAt}\`
- **Database Engine:** PostgreSQL 15+ (compatible with Neon, Supabase, Render, Aiven, Railway, Docker & self-hosted PostgreSQL)
- **Migrations Included:** \`001_core_schema.sql\` through \`033_platform_fees.sql\`
${hasLiveCounts ? `- **Snapshot Totals:** **${totalTables} tables**, **${totalRows} total rows**${stats?.byteSize ? ` (${formatBytesCompact(stats.byteSize)} SQL)` : ''}\n` : ''}
---

## 1. What Is Inside Your Backup File (\`.sql\`)

Every FileStore full database backup is a **single, transactional, self-contained PostgreSQL SQL script** created inside a consistent \`REPEATABLE READ READ ONLY\` snapshot:

1. **Full Schema DDL** — Replays all FileStore migrations (\`CREATE TABLE IF NOT EXISTS\`, constraints, and indexes) so the backup can restore onto a **brand-new empty database** with zero prep.
2. **Clean Snapshot Reset** — Runs \`TRUNCATE TABLE ... RESTART IDENTITY CASCADE\` before data import so restoring onto an already-initialized database never collides with seed rows or primary keys.
3. **Topologically Ordered Data (\`INSERT\`)** — Tables are exported in parent-before-child foreign-key order, requiring **no superuser privileges** (works cleanly on Neon, Supabase, Render, and Aiven).
4. **Lossless Type Encoding** — Correctly preserves \`TIMESTAMPTZ\`, \`JSONB\`, \`TEXT[]\` arrays, \`BYTEA\` binary images (e.g. Delivery Bot \`/start\` banners), \`BIGINT\` Telegram IDs, and escaped multiline strings.
5. **Sequence Synchronization (\`setval\`)** — Resets every \`BIGSERIAL\` / \`SERIAL\` sequence to \`MAX(id)\` so new records created after restore never conflict.

---

## 2. Critical Environment Secrets to Back Up Alongside SQL

Your PostgreSQL backup stores application data safely, including encrypted/hashed fields. **Keep your environment secrets backed up separately** (never stored in plaintext inside the database):

| Env Variable | Why It Matters After Restore |
|---|---|
| \`TOKEN_ENCRYPTION_KEY\` | **Critical.** Decrypts \`delivery_bots.bot_token_ciphertext\`, \`shortener_providers.api_key_ciphertext\`, and \`payment_methods.secret_ciphertext\`. If lost, you must re-enter bot tokens, shortener API keys, and FamPay Gmail credentials. *(Note: if \`TOKEN_ENCRYPTION_KEY\` was auto-generated in \`app_settings\`, it is included inside \`app_settings\`.)* |
| \`MAIN_BOT_TOKEN\` | Telegram Main Bot token. |
| \`ADMIN_IDS\` | Comma-separated Telegram user IDs allowed Owner access in bots & Web Panel. |
| \`DATABASE_URL\` | PostgreSQL connection string for your active/restored database. |

### Hashed Fields (Do Not Need Decryption Key)
- \`web_access_tokens.token_hash\`: SHA-256 hash of user \`fs_...\` Web Panel login tokens — existing user tokens keep working immediately after restore.
- \`checkpoint_sessions.verification_token\`: Per-session verification token.

---

## 3. Database Schema Reference (Table-by-Table)

### A. Core Identity, Settings & Audit
- **\`users\`**${countTag('users')} — Every Telegram user who interacted with the Main Bot or any Delivery Bot (\`telegram_id\` PK, \`username\`, \`first_name\`, \`is_blocked\`, \`last_seen_at\`).
- **\`app_settings\`**${countTag('app_settings')} — Global JSONB configuration store (\`checkpoint_enabled\`, \`force_sub_global\`, \`bot_slot_settings\`, \`referral_settings\`, \`platform_fee_settings\`, fallback \`token_encryption_key\`).
- **\`activity_logs\`**${countTag('activity_logs')} — Platform audit & event log (\`event_type\`, \`actor_telegram_id\`, \`target_telegram_id\`, \`details\` JSONB).
- **\`schema_migrations\`**${countTag('schema_migrations')} — Tracks applied migration versions & SHA-256 checksums so startup avoids re-applying completed migrations.

### B. Media Storage & File Indexing
- **\`storage_channels\`**${countTag('storage_channels')} — Telegram storage channels/groups (\`owner_telegram_id\` NULL for platform-shared or creator ID, \`telegram_chat_id\`, \`role\`, \`priority\`, \`is_enabled\`).
- **\`files\`**${countTag('files')} — Indexed media records (\`file_code\` unique, \`file_name\`, \`file_type\`, \`file_size\`, \`telegram_file_id\`, \`telegram_file_unique_id\`, \`uploaded_by\`, \`status\`).
- **\`storage_messages\`**${countTag('storage_messages')} — Maps each \`files.id\` to its archived \`telegram_message_id\` inside \`storage_channels.id\`. Used to copy/deliver media reliably across bots.
- **\`tags\`**${countTag('tags')} & **\`file_tags\`**${countTag('file_tags')} — Optional file categorization tags.
- **\`file_ingest_requests\`**${countTag('file_ingest_requests')} — Idempotency table preventing duplicate indexing of forwarded Telegram messages.

### C. Free Shareable Links & Analytics
- **\`share_links\`**${countTag('share_links')} — Free single-file and \`/Batch\` deep links (\`public_code\` unique, \`title\`, \`kind\`, \`is_enabled\`, \`created_by\`).
- **\`share_link_items\`**${countTag('share_link_items')} — Ordered media items (\`file_id\`, \`position\`) belonging to a \`share_links\` bundle.
- **\`link_open_events\`**${countTag('link_open_events')} — Time-series analytics for every link open across \`share\`, \`paid_file\`, and \`paid_batch\` (\`owner_telegram_id\`, \`delivery_bot_id\`, \`viewer_telegram_id\`).

### D. Delivery Bots, Queue & Auto-Delete
- **\`delivery_bots\`**${countTag('delivery_bots')} — Managed platform & creator delivery bots (\`telegram_bot_id\`, \`username\`, \`owner_telegram_id\`, \`bot_token_ciphertext\`, \`role\`, \`priority\`, \`start_message\`, \`start_image_url\`, \`start_image_data\` BYTEA, \`start_image_mime\`).
- **\`delivery_jobs\`**${countTag('delivery_jobs')} — Queued file/batch delivery jobs (\`delivery_bot_id\`, \`requester_telegram_id\`, \`status\`, \`attempt_count\`, \`last_error\`).
- **\`delivery_items\`**${countTag('delivery_items')} & **\`delivery_attempts\`**${countTag('delivery_attempts')} — Individual file rows and attempt history per delivery job.
- **\`delivery_bot_user_activity\`**${countTag('delivery_bot_user_activity')} — Per-bot subscriber tracking used for creator/owner user directories and broadcast targeting (\`delivery_bot_id\`, \`user_telegram_id\`, \`interaction_count\`, \`last_seen_at\`).
- **\`delivery_settings\`**${countTag('delivery_settings')} — Delivery engine settings such as global \`auto_delete_minutes\`.
- **\`scheduled_message_deletions\`**${countTag('scheduled_message_deletions')} — Pending and completed auto-delete timers with worker lease locking & retry backoff.
- **\`bot_slot_purchases\`**${countTag('bot_slot_purchases')} — Extra creator Delivery Bot slot unlocks paid via wallet balance, FamPay UPI, or Telegram Stars.

### E. Access Gates (Force-Sub & URL Shorteners)
- **\`force_sub_channels\`**${countTag('force_sub_channels')} — Force-subscription channels/groups (\`owner_telegram_id\`, \`telegram_chat_id\`, \`invite_link\`, \`is_enabled\`).
- **\`shortener_providers\`**${countTag('shortener_providers')} — URL shortener APIs per owner/creator (\`base_url\`, \`api_endpoint\`, \`api_key_ciphertext\`, \`checkpoint_minutes\`, \`priority\`, \`is_enabled\`).
- **\`checkpoint_sessions\`**${countTag('checkpoint_sessions')} — Active shortener verification challenges (\`user_telegram_id\`, \`provider_id\`, \`verification_token\`, \`status\`, \`expires_at\`).
- **\`user_checkpoint_state\`**${countTag('user_checkpoint_state')} & **\`creator_checkpoint_states\`**${countTag('creator_checkpoint_states')} — Tracks unlocked shortener pass windows globally and per creator.
- **\`user_creator_settings\`**${countTag('user_creator_settings')} — Per-creator toggles & limits (\`checkpoint_enabled\`, \`force_sub_enabled\`, \`payout_upi_id\`, \`extra_bot_slots\`).

### F. Premium Plans, Payments & Paid Links
- **\`premium_plans\`**${countTag('premium_plans')} — Platform-wide (\`owner_telegram_id IS NULL\`) and Creator-specific (\`owner_telegram_id\`) VIP plans (\`name\`, \`price_minor\`, \`currency\`, \`duration_days\`).
- **\`premium_memberships\`**${countTag('premium_memberships')} — Active/expired user VIP passes scoped by owner or creator.
- **\`access_grants\`**${countTag('access_grants')} — Audit trail of granted/revoked memberships and unlocks.
- **\`payment_methods\`**${countTag('payment_methods')} — Gateway configs (\`fampay\`, \`telegram_stars\`, etc.) with \`public_config\` JSONB and encrypted \`secret_ciphertext\`.
- **\`payment_sessions\`**${countTag('payment_sessions')} — Active checkout sessions (\`purpose\`, \`method\`, \`amount_minor\`, \`status\`, \`expires_at\`).
- **\`payment_transactions\`**${countTag('payment_transactions')} — Verified & applied payment ledger (\`external_transaction_id\`, \`utr\`, \`status\`, \`applied_at\`, \`recovery_attempts\`).
- **\`payment_provider_events\`**${countTag('payment_provider_events')} — Raw webhook / Gmail IMAP / Stars payment events linked to transactions.
- **\`paid_file_links\`**${countTag('paid_file_links')} & **\`paid_file_purchases\`**${countTag('paid_file_purchases')} — Single-file monetized links and unlocked buyer records.
- **\`paid_batch_links\`**${countTag('paid_batch_links')}, **\`paid_batch_items\`**${countTag('paid_batch_items')}, & **\`paid_batch_purchases\`**${countTag('paid_batch_purchases')} — Multi-file paid packs and buyer access records.

### G. Creator Wallets, Withdrawals, Referrals & Platform Fees
- **\`creator_wallets\`**${countTag('creator_wallets')} — Creator earnings balances per currency (\`available_minor\`, \`locked_minor\`, \`total_earned_minor\`, \`total_withdrawn_minor\`).
- **\`wallet_ledger\`**${countTag('wallet_ledger')} — Immutable credit/debit ledger (\`sale_credit\`, \`withdrawal_lock\`, \`withdrawal_paid\`, \`withdrawal_refund\`, \`bot_slot_unlock\`, \`referral_bonus\`).
- **\`withdrawal_requests\`**${countTag('withdrawal_requests')} — Creator UPI payout requests (\`pending\`, \`paid\`, \`rejected\`, \`payout_reference\`).
- **\`referral_codes\`**${countTag('referral_codes')} & **\`referrals\`**${countTag('referrals')} — Unique creator invite tokens and one-time referral reward records.
- **\`platform_fee_ledger\`**${countTag('platform_fee_ledger')} — Immutable record of gross amount, configured fee BPS/percentage, fee deducted, and creator net credit on paid link & creator premium sales.

### H. Broadcasts & Web Control Panel Auth
- **\`creator_broadcasts\`**${countTag('creator_broadcasts')} — Broadcast campaigns created by creators or the Owner on behalf of a creator bot (\`message_text\`, \`media_type\`, \`media_file_id\`, \`buttons_json\`, \`status\`, \`sent_count\`).
- **\`creator_broadcast_recipients\`**${countTag('creator_broadcast_recipients')} — Per-recipient delivery status for each broadcast campaign.
- **\`web_access_tokens\`**${countTag('web_access_tokens')} — Hashed \`fs_...\` login tokens (\`token_hash\`, \`token_prefix\`, \`rotated_at\`, \`last_used_at\`).

---

## 4. Step-by-Step Restore Instructions

### Before You Restore
1. **Stop running FileStore bot instances** briefly so polling bots do not write mid-restore.
2. Prepare your target PostgreSQL database (empty database or existing FileStore database you want to overwrite).
3. Ensure you have your \`TOKEN_ENCRYPTION_KEY\` and \`MAIN_BOT_TOKEN\` ready.

### Option A: Restore via \`psql\` CLI (Recommended)
\`\`\`bash
# For an uncompressed .sql backup:
psql "$NEW_DATABASE_URL" -v ON_ERROR_STOP=1 -f filestore-db-backup-YYYYMMDD-HHmmss.sql

# For a gzipped .sql.gz backup (automatically used if backup > 45 MB):
gunzip -c filestore-db-backup-YYYYMMDD-HHmmss.sql.gz | psql "$NEW_DATABASE_URL" -v ON_ERROR_STOP=1
\`\`\`

### Option B: Restore via Neon / Supabase / pgAdmin / DBeaver
1. Open the SQL Editor or query console connected to your target PostgreSQL database.
2. Open/upload \`filestore-db-backup-YYYYMMDD-HHmmss.sql\`.
3. Execute the full script. It runs inside \`BEGIN; ... COMMIT;\`, so either the entire snapshot commits cleanly or rolls back safely on error.

### Post-Restore Verification Checklist
1. Point your hosting service's \`DATABASE_URL\` to the restored database and confirm \`TOKEN_ENCRYPTION_KEY\` matches the original instance.
2. Start the FileStore application and verify \`GET /health\` reports:
   - \`database: "connected"\`
   - \`telegram: "connected"\`
   - \`delivery: "connected"\`
3. Run \`/admin status\` in the Main Bot to confirm tracked users, files, delivery bots, and revenue match your snapshot.
`;
}
