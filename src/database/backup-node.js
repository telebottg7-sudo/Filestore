import { createReadStream, createWriteStream } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { BackupFailure } from './backup-errors.js';
import pg from 'pg';
import { databaseIdentity } from './backup-config.js';
import { MAX_BACKUP_BYTES } from './backup-crypto.js';

export const PG_DUMP_MAGIC = Buffer.from('PGDMP');
export const NODE_BACKUP_MAGIC = Buffer.from('FSPGBKP1');
const NODE_BACKUP_FORMAT = 'filestore-pg-snapshot-v1';
const EXCLUDED_TABLE = { schema: 'public', name: 'filestore_recovery_marker' };
const CURSOR_NAME = 'filestore_backup_cursor';
const FETCH_BATCH_SIZE = 500;
const RAW_TEXT_TYPES = { getTypeParser: () => (value) => value };
const SAFE_INT_PATTERN = /^-?\d+$/;
const SAFE_DATA_TYPE_PATTERN = /^(smallint|integer|bigint)$/i;

export function quoteIdent(identifier) {
  if (typeof identifier !== 'string' || identifier.length === 0 || identifier.includes('\0')) {
    throw new Error('Invalid PostgreSQL identifier in backup archive.');
  }
  return '"' + identifier.replace(/"/g, '""') + '"';
}

function qualName(schema, name) {
  return quoteIdent(schema) + '.' + quoteIdent(name);
}

function safeNumericString(value, label) {
  const text = String(value ?? '');
  if (!SAFE_INT_PATTERN.test(text)) {
    throw new Error('Invalid sequence ' + label + ' in backup archive.');
  }
  return text;
}

function safePgError(error, fallback) {
  if (error instanceof BackupFailure) return error;
  const code = String(error?.code ?? '').toUpperCase();
  const fail = (code, message) => new BackupFailure(code, message);
  if (['28P01','28000'].includes(code)) return fail('DATABASE_AUTH','Database authentication failed. Check the configured database URL.');
  if (code === '42501') return fail('DATABASE_PERMISSION','Database user lacks permission to read backup data.');
  if (['53100','53200','53300','53400'].includes(code)) return fail('DATABASE_QUOTA','Database quota or resource limit reached.');
  if (['ECONNREFUSED','ENOTFOUND','ETIMEDOUT','ECONNRESET','EAI_AGAIN','08001','08006'].includes(code)) return fail('DATABASE_CONNECT','Database connection failed. Check host, network, SSL and database availability.');
  if (['ENOSPC','EDQUOT'].includes(code)) return fail('DISK_FULL','Temporary server disk space is insufficient.');
  return fail('DUMP_FAILED',fallback);
}

export async function detectBackupFormat(file) {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(NODE_BACKUP_MAGIC.length);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead >= PG_DUMP_MAGIC.length && header.subarray(0, PG_DUMP_MAGIC.length).equals(PG_DUMP_MAGIC)) {
      return 'pg_dump';
    }
    if (bytesRead >= NODE_BACKUP_MAGIC.length && header.equals(NODE_BACKUP_MAGIC)) {
      return 'node-pg';
    }
    return 'unknown';
  } finally {
    await handle.close();
  }
}

async function writeLine(stream, record) {
  const line = JSON.stringify(record) + '\n';
  if (!stream.write(line, 'utf8')) {
    await once(stream, 'drain');
  }
}

function createNodePgClient(url) {
  databaseIdentity(url);
  return new pg.Client({
    connectionString: url,
    connectionTimeoutMillis: 15_000,
    query_timeout: 5 * 60_000,
    application_name: 'filestore-backup',
  });
}

function isExcludedTable(schema, name) {
  return schema === EXCLUDED_TABLE.schema && name === EXCLUDED_TABLE.name;
}

/**
 * Exports a transaction-consistent PostgreSQL snapshot using node-postgres
 * without requiring pg_dump. Uses a fixed magic header followed by gzipped NDJSON
 * so restorePostgres can distinguish it from pg_dump custom archives cleanly.
 */
export async function dumpPostgresWithNode(url, file, options = {}) {
  if (!url) throw new Error('No active database configured.');
  const client = options.client ?? createNodePgClient(url);
  const ownsClient = !options.client;
  const maxBytes = options.maxBytes ?? MAX_BACKUP_BYTES - 36;
  const out = createWriteStream(file, { flags: 'wx', mode: 0o600 });
  const gzip = createGzip({ level: 6 });
  let streamError = null;
  let transfer;
  out.on('error', (err) => { streamError = err; });
  gzip.on('error', (err) => { streamError = err; });

  try {
    if (ownsClient) await client.connect();
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("SET LOCAL search_path = pg_catalog");
    await client.query("SET LOCAL bytea_output = 'hex'");
    await client.query("SET LOCAL standard_conforming_strings = on");
    await client.query("SET LOCAL TimeZone = 'UTC'");
    await client.query("SET LOCAL DateStyle = 'ISO, YMD'");

    // Write magic prefix raw so restore can identify format from the first 8 bytes.
    if (!out.write(NODE_BACKUP_MAGIC)) {
      await once(out, 'drain');
    }
    transfer = pipeline(gzip, out);
    transfer.catch(err => { streamError = err; });

    const versionRes = await client.query('SHOW server_version');
    const serverVersion = String(versionRes.rows?.[0]?.server_version ?? 'unknown');
    await writeLine(gzip, {
      t: 'meta',
      format: NODE_BACKUP_FORMAT,
      serverVersion,
      createdAt: new Date().toISOString(),
    });

    // Provider-managed schemas (auth, storage, etc.) must never be copied.
    const unsupported = await client.query(`SELECT EXISTS(
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND (c.relkind IN ('v','m','f','p') OR c.relrowsecurity)
      UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public'
      UNION ALL SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND NOT t.tgisinternal
      UNION ALL SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
      WHERE n.nspname='public' AND t.typtype IN ('e','d')
    ) AS unsupported`);
    if (unsupported.rows[0]?.unsupported) throw new BackupFailure('CLIENT_REQUIRED','This schema uses additional PostgreSQL objects; a compatible pg_dump client is required.');
    const sequencesRes = await client.query(`
      SELECT s.schemaname, s.sequencename, s.data_type,
             s.start_value::text AS start_value,
             s.min_value::text AS min_value,
             s.max_value::text AS max_value,
             s.increment_by::text AS increment_by,
             s.cycle,
             s.cache_size::text AS cache_size,
             tn.nspname AS owner_schema,
             tc.relname AS owner_table,
             ta.attname AS owner_column
      FROM pg_sequences s
      JOIN pg_namespace sn ON sn.nspname = s.schemaname
      JOIN pg_class sc ON sc.relnamespace = sn.oid AND sc.relname = s.sequencename AND sc.relkind = 'S'
      LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass
        AND d.objid = sc.oid
        AND d.deptype = 'a'
        AND d.refclassid = 'pg_class'::regclass
      LEFT JOIN pg_class tc ON tc.oid = d.refobjid
      LEFT JOIN pg_namespace tn ON tn.oid = tc.relnamespace
      LEFT JOIN pg_attribute ta ON ta.attrelid = tc.oid AND ta.attnum = d.refobjsubid
      WHERE s.schemaname = 'public'
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend di
          WHERE di.classid = 'pg_class'::regclass
            AND di.objid = sc.oid
            AND di.deptype = 'i'
        )
      ORDER BY s.schemaname, s.sequencename
    `);

    for (const seq of sequencesRes.rows) {
      if (seq.owner_schema && seq.owner_table && isExcludedTable(seq.owner_schema, seq.owner_table)) {
        continue;
      }
      const stateRes = await client.query(
        'SELECT last_value::text AS last_value, is_called FROM ' + qualName(seq.schemaname, seq.sequencename)
      );
      const state = stateRes.rows[0];
      await writeLine(gzip, {
        t: 'sequence',
        schema: seq.schemaname,
        name: seq.sequencename,
        dataType: seq.data_type,
        startValue: seq.start_value,
        minValue: seq.min_value,
        maxValue: seq.max_value,
        incrementBy: seq.increment_by,
        cycle: Boolean(seq.cycle),
        cacheSize: seq.cache_size,
        lastValue: state?.last_value ?? seq.start_value,
        isCalled: Boolean(state?.is_called),
        ownedBy: seq.owner_schema && seq.owner_table && seq.owner_column
          ? { schema: seq.owner_schema, table: seq.owner_table, column: seq.owner_column }
          : null,
      });
    }

    const tablesRes = await client.query(`
      SELECT n.nspname AS schema, c.relname AS name, c.oid AS oid
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind = 'r'
      ORDER BY n.nspname, c.relname
    `);

    const tables = tablesRes.rows.filter((t) => t.schema === 'public' && !isExcludedTable(t.schema, t.name));
    const tableColumns = new Map();

    for (const table of tables) {
      const colsRes = await client.query(`
        SELECT a.attname AS name,
               format_type(a.atttypid, a.atttypmod) AS type,
               a.attnotnull AS not_null,
               pg_get_expr(ad.adbin, ad.adrelid) AS default_expr,
               a.attidentity AS identity,
               a.attgenerated AS generated
        FROM pg_attribute a
        LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
        WHERE a.attrelid = $1::oid
          AND a.attnum > 0
          AND NOT a.attisdropped
        ORDER BY a.attnum
      `, [table.oid]);

      if (colsRes.rows.some(col => col.identity || col.generated)) throw new BackupFailure('CLIENT_REQUIRED','This schema uses identity or generated columns; a compatible pg_dump client is required.');
      const columns = colsRes.rows.map((col) => ({
        name: col.name,
        type: col.type,
        notNull: Boolean(col.not_null),
        defaultExpr: col.default_expr ?? null,
        identity: col.identity || '',
        generated: col.generated || '',
      }));
      tableColumns.set(qualName(table.schema, table.name), columns);
      await writeLine(gzip, {
        t: 'table',
        schema: table.schema,
        name: table.name,
        columns,
      });
    }

    let totalRows = 0;
    for (const table of tables) {
      const qTable = qualName(table.schema, table.name);
      const columns = tableColumns.get(qTable) ?? [];
      const dataCols = columns.filter((c) => c.generated !== 's');
      if (dataCols.length === 0) continue;

      const selectList = dataCols.map((c) => quoteIdent(c.name)).join(', ');
      await client.query(
        'DECLARE ' + quoteIdent(CURSOR_NAME) + ' NO SCROLL CURSOR FOR SELECT ' + selectList + ' FROM ' + qTable
      );
      try {
        for (;;) {
          if (streamError) throw streamError;
          const batch = await client.query({
            text: 'FETCH ' + FETCH_BATCH_SIZE + ' FROM ' + quoteIdent(CURSOR_NAME),
            rowMode: 'array',
            types: RAW_TEXT_TYPES,
          });
          if (!batch.rows.length) break;
          for (const values of batch.rows) {
            await writeLine(gzip, { t: 'row', schema: table.schema, table: table.name, values });
            totalRows += 1;
          }
          if (batch.rows.length < FETCH_BATCH_SIZE) break;
        }
      } finally {
        await client.query('CLOSE ' + quoteIdent(CURSOR_NAME)).catch(() => {});
      }
    }

    const constraintsRes = await client.query(`
      SELECT n.nspname AS schema,
             t.relname AS table_name,
             c.conname AS name,
             c.contype AS contype,
             pg_get_constraintdef(c.oid, false) AS def
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relkind = 'r'
        AND c.contype IN ('p', 'u', 'c', 'f')
      ORDER BY
        CASE c.contype WHEN 'p' THEN 1 WHEN 'u' THEN 2 WHEN 'c' THEN 3 ELSE 4 END,
        n.nspname, t.relname, c.conname
    `);
    for (const con of constraintsRes.rows) {
      if (isExcludedTable(con.schema, con.table_name)) continue;
      await writeLine(gzip, {
        t: 'constraint',
        schema: con.schema,
        table: con.table_name,
        name: con.name,
        contype: con.contype,
        def: con.def,
      });
    }

    const indexesRes = await client.query(`
      SELECT n.nspname AS schema,
             t.relname AS table_name,
             i.relname AS index_name,
             pg_get_indexdef(ix.indexrelid) AS def
      FROM pg_index ix
      JOIN pg_class t ON t.oid = ix.indrelid
      JOIN pg_class i ON i.oid = ix.indexrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      LEFT JOIN pg_constraint c ON c.conindid = ix.indexrelid
      WHERE n.nspname = 'public'
        AND t.relkind = 'r'
        AND c.oid IS NULL
      ORDER BY n.nspname, t.relname, i.relname
    `);
    for (const idx of indexesRes.rows) {
      if (isExcludedTable(idx.schema, idx.table_name)) continue;
      await writeLine(gzip, {
        t: 'index',
        schema: idx.schema,
        table: idx.table_name,
        name: idx.index_name,
        def: idx.def,
      });
    }

    await writeLine(gzip, { t: 'end', tables: tables.length, rows: totalRows });
    gzip.end();
    await transfer;
    if (streamError) throw streamError;

    const compressedSize = (await stat(file)).size;
    if (compressedSize > maxBytes) {
      throw new BackupFailure('ARCHIVE_TOO_LARGE','Database backup exceeds the 1 GiB encrypted archive limit.');
    }

    await client.query('COMMIT');
    return { mode: 'node-pg', serverVersion, tables: tables.length, rows: totalRows, bytes: compressedSize };
  } catch (error) {
    gzip.destroy();
    out.destroy();
    await client.query('ROLLBACK').catch(() => {});
    if (transfer) await transfer.catch(() => {});
    await rm(file, { force: true }).catch(() => {});
    throw safePgError(error, 'Built-in PostgreSQL snapshot failed. Check database permissions and connection.');
  } finally {
    if (ownsClient) await client.end().catch(() => {});
  }
}

function buildCreateTableSql(record) {
  const cols = record.columns.map((col) => {
    let part = quoteIdent(col.name) + ' ' + col.type;
    if (col.generated === 's' && col.defaultExpr) {
      part += ' GENERATED ALWAYS AS (' + col.defaultExpr + ') STORED';
    } else if (col.identity === 'a') {
      part += ' GENERATED ALWAYS AS IDENTITY';
    } else if (col.identity === 'd') {
      part += ' GENERATED BY DEFAULT AS IDENTITY';
    } else if (col.defaultExpr !== null && col.defaultExpr !== undefined) {
      part += ' DEFAULT ' + col.defaultExpr;
    }
    if (col.notNull) part += ' NOT NULL';
    return part;
  });
  return 'CREATE TABLE ' + qualName(record.schema, record.name) + ' (' + cols.join(', ') + ')';
}

function buildCreateSequenceSql(record) {
  const dataType = String(record.dataType ?? 'bigint');
  if (!SAFE_DATA_TYPE_PATTERN.test(dataType)) {
    throw new Error('Restore refused: invalid sequence data type in backup archive.');
  }
  return [
    'CREATE SEQUENCE', qualName(record.schema, record.name),
    'AS', dataType,
    'INCREMENT BY', safeNumericString(record.incrementBy, 'increment'),
    'MINVALUE', safeNumericString(record.minValue, 'minimum'),
    'MAXVALUE', safeNumericString(record.maxValue, 'maximum'),
    'START WITH', safeNumericString(record.startValue, 'start'),
    'CACHE', safeNumericString(record.cacheSize, 'cache'),
    record.cycle ? 'CYCLE' : 'NO CYCLE',
  ].join(' ');
}

/**
 * Restores a verified FSPGBKP1 archive into an already-verified empty standby
 * PostgreSQL client inside a single transaction.
 */
export async function restorePostgresWithNode(client, file, manifest = null) {
  const format = await detectBackupFormat(file);
  if (format !== 'node-pg') {
    throw new Error('Restore refused: unrecognized backup archive format.');
  }

  const input = createReadStream(file, { start: NODE_BACKUP_MAGIC.length });
  const gunzip = createGunzip();
  input.on('error', (err) => gunzip.destroy(err));
  const rl = createInterface({ input: input.pipe(gunzip), crlfDelay: Infinity });

  const tableDefs = new Map();
  const sequences = [];
  const primaryConstraints = [];
  const foreignConstraints = [];
  const indexes = [];
  let sawMeta = false;
  let sawEnd = false;
  let tableCount = 0;
  let rowCount = 0;
  let pendingTableKey = null;
  let pendingRows = [];

  async function flushRows() {
    if (!pendingTableKey || pendingRows.length === 0) return;
    const def = tableDefs.get(pendingTableKey);
    if (!def) throw new Error('Restore refused: row encountered before table definition.');
    const dataCols = def.columns.filter((c) => c.generated !== 's');
    const colList = dataCols.map((c) => quoteIdent(c.name)).join(', ');
    const overriding = dataCols.some((c) => c.identity === 'a') ? ' OVERRIDING SYSTEM VALUE' : '';
    const batchSize = Math.max(1, Math.min(200, Math.floor(50_000 / Math.max(1, dataCols.length))));

    for (let i = 0; i < pendingRows.length; i += batchSize) {
      const slice = pendingRows.slice(i, i + batchSize);
      const params = [];
      const tuples = [];
      for (const values of slice) {
        if (!Array.isArray(values) || values.length !== dataCols.length) {
          throw new Error('Restore refused: row column count mismatch in backup archive.');
        }
        const placeholders = values.map((val, idx) => {
          params.push(val);
          return 'CAST($' + params.length + ' AS ' + dataCols[idx].type + ')';
        });
        tuples.push('(' + placeholders.join(', ') + ')');
      }
      await client.query(
        'INSERT INTO ' + qualName(def.schema, def.name) + ' (' + colList + ')' + overriding + ' VALUES ' + tuples.join(', '),
        params
      );
    }
    pendingRows = [];
  }

  let inTransaction = false;
  try {
    await client.query('BEGIN');
    inTransaction = true;
    await client.query("SET LOCAL search_path = pg_catalog, public");
    await client.query("SET LOCAL standard_conforming_strings = on");
    await client.query("SET LOCAL TimeZone = 'UTC'");
    await client.query("SET LOCAL DateStyle = 'ISO, YMD'");

    for await (const line of rl) {
      if (!line.trim()) continue;
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        throw new Error('Restore refused: malformed backup archive entry.');
      }
      if (!sawMeta) {
        if (record?.t !== 'meta' || record?.format !== NODE_BACKUP_FORMAT) {
          throw new Error('Restore refused: invalid backup snapshot header.');
        }
        sawMeta = true;
        continue;
      }
      if (sawEnd) {
        throw new Error('Restore refused: unexpected trailing data in backup archive.');
      }

      if (record.t !== 'end' && (record.schema !== 'public' || record.ownedBy && record.ownedBy.schema !== 'public')) {
        throw new Error('Restore refused: backup contains non-public schema records.');
      }
      if (record.t === 'sequence') {
        await client.query(buildCreateSequenceSql(record));
        sequences.push(record);
      } else if (record.t === 'table') {
        if (!Array.isArray(record.columns)) {
          throw new Error('Restore refused: invalid table metadata in backup archive.');
        }
        await client.query(buildCreateTableSql(record));
        const key = qualName(record.schema, record.name);
        tableDefs.set(key, record);
        tableCount += 1;
      } else if (record.t === 'row') {
        const key = qualName(record.schema, record.table);
        if (pendingTableKey !== key) {
          await flushRows();
          pendingTableKey = key;
        }
        pendingRows.push(record.values);
        rowCount += 1;
        if (pendingRows.length >= 200) {
          await flushRows();
        }
      } else if (record.t === 'constraint') {
        if (record.contype === 'f') {
          foreignConstraints.push(record);
        } else if (['p', 'u', 'c'].includes(record.contype)) {
          primaryConstraints.push(record);
        } else {
          throw new Error('Restore refused: unsupported constraint type in backup archive.');
        }
      } else if (record.t === 'index') {
        indexes.push(record);
      } else if (record.t === 'end') {
        await flushRows();
        if (record.tables !== tableCount || record.rows !== rowCount) {
          throw new Error('Restore refused: backup archive record count mismatch.');
        }
        sawEnd = true;
      } else {
        throw new Error('Restore refused: unknown entry type in backup archive.');
      }
    }

    if (!sawMeta || !sawEnd) {
      throw new Error('Restore refused: truncated backup archive.');
    }

    for (const seq of sequences) {
      const qSeq = qualName(seq.schema, seq.name);
      await client.query('SELECT setval($1::regclass, $2::bigint, $3::boolean)', [
        qSeq,
        safeNumericString(seq.lastValue, 'value'),
        Boolean(seq.isCalled),
      ]);
      if (seq.ownedBy?.schema && seq.ownedBy?.table && seq.ownedBy?.column) {
        await client.query(
          'ALTER SEQUENCE ' + qSeq + ' OWNED BY ' + qualName(seq.ownedBy.schema, seq.ownedBy.table) + '.' + quoteIdent(seq.ownedBy.column)
        );
      }
    }

    for (const con of primaryConstraints) {
      await client.query(
        'ALTER TABLE ' + qualName(con.schema, con.table) + ' ADD CONSTRAINT ' + quoteIdent(con.name) + ' ' + String(con.def)
      );
    }
    for (const con of foreignConstraints) {
      await client.query(
        'ALTER TABLE ' + qualName(con.schema, con.table) + ' ADD CONSTRAINT ' + quoteIdent(con.name) + ' ' + String(con.def)
      );
    }
    for (const idx of indexes) {
      await client.query(String(idx.def));
    }

    if (manifest) {
      for (const name of ['users','files','payment_transactions','schema_migrations']) {
        if (!tableDefs.has(qualName('public',name))) throw new Error('Restore refused: required FileStore tables are missing.');
      }
      await client.query('CREATE TABLE public.filestore_recovery_marker(backup_id TEXT PRIMARY KEY, snapshot_at TIMESTAMPTZ NOT NULL, restored_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
      await client.query('INSERT INTO public.filestore_recovery_marker(backup_id,snapshot_at) VALUES($1,$2)',[manifest.backupId,manifest.createdAt]);
    }
    await client.query('COMMIT');
    inTransaction = false;
  } catch (error) {
    if (inTransaction) {
      await client.query('ROLLBACK').catch(() => {});
    }
    if (String(error?.message ?? '').startsWith('Restore refused:')) throw error;
    throw new Error('Standby restore failed while applying backup snapshot.');
  } finally {
    rl.close();
    gunzip.destroy();
    input.destroy();
  }
}
