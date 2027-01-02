import { spawn } from 'node:child_process';
import pg from 'pg';
import { BackupFailure, pgFailure } from './backup-errors.js';
import { detectBackupFormat, dumpPostgresWithNode, restorePostgresWithNode } from './backup-node.js';
import { databaseIdentity } from './backup-config.js';

// DSN goes in the child environment (not argv/logs); never forward stderr, which
// may contain credentials or confidential database values.
export function pgToolEnvironment(raw) {
  databaseIdentity(raw);
  const url = new URL(raw);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name])=>['PATH','HOME','LANG','LC_ALL','TMPDIR','SSL_CERT_FILE','SSL_CERT_DIR','SYSTEMROOT'].includes(name)));
  Object.assign(env,{PGHOST:url.hostname.replace(/^\[|\]$/g,''),PGPORT:url.port || '5432',PGUSER:decodeURIComponent(url.username),PGPASSWORD:decodeURIComponent(url.password),PGDATABASE:decodeURIComponent(url.pathname.slice(1)),PGCONNECT_TIMEOUT:'15',PGSSLMODE:'require'});
  const options={sslmode:'PGSSLMODE',channel_binding:'PGCHANNELBINDING',sslrootcert:'PGSSLROOTCERT',sslcert:'PGSSLCERT',sslkey:'PGSSLKEY',options:'PGOPTIONS',application_name:'PGAPPNAME',target_session_attrs:'PGTARGETSESSIONATTRS',connect_timeout:'PGCONNECT_TIMEOUT'};
  for (const [k,v] of url.searchParams) {
    if (!Object.hasOwn(options,k)) throw new BackupFailure('DATABASE_URL_OPTION','Unsupported PostgreSQL backup connection option. Use a direct PostgreSQL URL.');
    env[options[k]]=v;
  }
  return env;
}
export function runPgTool(program, args, url) {
  return new Promise((resolve, reject) => {
    const child = spawn(program,args,{env:pgToolEnvironment(url),stdio:['ignore','ignore','pipe'],shell:false});
    // Consume the complete stream to avoid blocking the child; retain only
    // a bounded prefix for classification, never return or log the raw text.
    let stderr='',timedOut=false;
    child.stderr.on('data',chunk=>{if(stderr.length<16384)stderr+=(chunk.toString()).slice(0,16384-stderr.length);});
    const timer = setTimeout(()=>{timedOut=true;child.kill('SIGKILL');},15*60_000);
    child.once('error',()=>{clearTimeout(timer);reject(pgFailure(program,'','missing'));});
    child.once('close',code=>{clearTimeout(timer);if(code===0&&!timedOut)resolve();else reject(pgFailure(program,stderr,timedOut?'timeout':'exit'));});
  });
}
export async function dumpPostgres(url,file,io={}) {
  if (!url) throw new Error('No active database configured.');
  const run=io.runPgTool??runPgTool;
  const nodeDump=io.dumpPostgresWithNode??dumpPostgresWithNode;
  try {
    await run('pg_dump',['--format=custom','--compress=6','--no-owner','--no-privileges','--schema=public','--exclude-table=public.filestore_recovery_marker','--file',file],url);
    return {mode:'pg_dump'};
  } catch(error) {
    if (error?.code==='CLIENT_MISSING' || error?.code==='ENOENT') return nodeDump(url,file);
    throw error;
  }
}

export async function requireRestoredStandby(pool) {
  const check = await pool.query("SELECT to_regclass('public.filestore_recovery_marker') AS marker, to_regclass('public.users') AS users, to_regclass('public.payment_transactions') AS payments, to_regclass('public.schema_migrations') AS migrations");
  if (!check.rows[0]?.marker || !check.rows[0]?.users || !check.rows[0]?.payments || !check.rows[0]?.migrations) throw new Error('Standby is not restored. Restore a verified backup before activation.');
  const marker = await pool.query('SELECT backup_id FROM public.filestore_recovery_marker LIMIT 1');
  if (!marker.rows[0]?.backup_id) throw new Error('Standby recovery marker is missing.');
}
export async function restorePostgres(config, file, manifest) {
  if (config.activeDatabase !== 'primary') throw new Error('Restore refused while standby is active.');
  if (!config.primaryUrl || !config.restoreUrl || databaseIdentity(config.primaryUrl) === databaseIdentity(config.restoreUrl)) throw new Error('Configure a distinct standby database before restoring.');
  const client = new pg.Client({connectionString:config.restoreUrl,connectionTimeoutMillis:15000});
  const lockId = 54817126;
  try {
    await client.connect();
    const lock = await client.query('SELECT pg_try_advisory_lock($1) AS acquired',[lockId]);
    if (!lock.rows[0]?.acquired) throw new Error('Another restore is running.');
    // Refuse any user relations, routines or types, including already restored snapshots.
    const occupied = await client.query(`SELECT EXISTS(
      SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public'
      AND c.relkind IN ('r','p','v','m','f','S')
      UNION ALL SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='public'
      UNION ALL SELECT 1 FROM pg_type t JOIN pg_namespace n ON n.oid=t.typnamespace
      WHERE n.nspname='public' AND t.typtype IN ('e','d')
    ) AS occupied`);
    if (occupied.rows[0]?.occupied !== false) throw new Error('Standby is not empty. Restore requires a fresh database; no existing data is overwritten.');
    const format=await detectBackupFormat(file);
    if(format==='pg_dump') {
    const database = pgToolEnvironment(config.restoreUrl).PGDATABASE;
    if (!/^[\w.-]+$/.test(database)) throw new Error('Restore refused: standby database name must contain only letters, digits, underscores, dots or hyphens.');
    await runPgTool('pg_restore',['--single-transaction','--exit-on-error','--no-owner','--no-privileges','--schema=public','--dbname='+database,file],config.restoreUrl);
    } else if(format==='node-pg') {
      await restorePostgresWithNode(client,file,manifest);
      return;
    } else throw new Error('Restore refused: unrecognized backup archive format.');
    const tables=await client.query("SELECT to_regclass('public.users') AS users,to_regclass('public.files') AS files,to_regclass('public.payment_transactions') AS payments,to_regclass('public.schema_migrations') AS migrations");
    if (Object.values(tables.rows[0]??{}).filter(Boolean).length!==4) throw new Error('Restore did not contain the required FileStore tables; standby activation is blocked.');
    await client.query('CREATE TABLE public.filestore_recovery_marker(backup_id TEXT PRIMARY KEY, snapshot_at TIMESTAMPTZ NOT NULL, restored_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    await client.query('INSERT INTO public.filestore_recovery_marker(backup_id,snapshot_at) VALUES($1,$2)',[manifest.backupId,manifest.createdAt]);
  } catch(error) {
    // Only surface our known generic messages; connection errors can expose secrets.
    if (/^(Restore refused|Configure a distinct|Another restore|Standby is not empty|pg_restore |Restore did not)/.test(error.message)) throw error;
    throw new Error('Standby restore failed. Check connection, permissions and the backup; do not activate this database.');
  } finally { await client.end().catch(()=>{}); }
}
