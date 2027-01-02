import { mkdtemp, rm, stat, open, writeFile, readFile, mkdir, rename, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadBackupConfig } from './backup-config.js';
import { validateBackupDestination } from './backup-settings.js';
import { encryptArchive, decryptArchive, signManifest, validateManifest, sha256, CHUNK_SIZE, MAX_BACKUP_BYTES, MAX_MANIFEST_BYTES } from './backup-crypto.js';
import { dumpPostgres, restorePostgres } from './backup-postgres.js';

async function temporary(fn) {
  const dir=await mkdtemp(join(tmpdir(),'filestore-backup-'));
  try { return await fn(dir); } finally { await rm(dir,{recursive:true,force:true}); }
}
async function readCatalog(path) {
  try {
    const parsed=JSON.parse(await readFile(path,'utf8'));
    return Array.isArray(parsed)?parsed.filter(x=>x && typeof x.createdAt==='string' && Array.isArray(x.messageIds)): [];
  } catch { return []; }
}
async function writeCatalog(path, entries) {
  await mkdir(dirname(path),{recursive:true,mode:0o700});
  const temp=path+'.'+randomUUID()+'.tmp';
  try { await writeFile(temp,JSON.stringify(entries),{mode:0o600,flag:'wx'}); await rename(temp,path); }
  finally { await rm(temp,{force:true}); }
}
async function downloadFile(telegram,fileId,limit) {
  // The signed manifest contains only file IDs, never URLs.
  const link=await telegram.getFileLink(fileId);
  const url=new URL(String(link));
  if(url.protocol!=='https:' || url.hostname!=='api.telegram.org') throw new Error('Unexpected Telegram download endpoint.');
  const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(120_000)});
  if (!response.ok || !response.body) throw new Error('Telegram backup download failed.');
  const length=Number(response.headers.get('content-length'));
  if (length>limit) { await response.body.cancel(); throw new Error('Telegram backup file exceeds allowed size.'); }
  const reader=response.body.getReader();
  const chunks=[];let size=0;
  try {
    for (;;) { const {done,value}=await reader.read(); if(done)break; size+=value.length; if(size>limit)throw new Error('Telegram backup file exceeds allowed size.'); chunks.push(Buffer.from(value)); }
    return Buffer.concat(chunks,size);
  } finally { await reader.cancel().catch(()=>{}); }
}

export function createBackupService(source=process.env,logger=console,io={}) {
  let config, invalid=false, busy=false, timer, stopped=true, lastError=null, lastSuccess=null, lastRestore=null, lastRestoreError=null;
  try { config=loadBackupConfig(source); } catch { invalid=true; logger.warn?.('Database backup configuration invalid; check backup environment variables.'); }
  const settings=io.settings;
  let setupReadFailed=false;
  async function initialize() {
    if(!settings)return;
    try {
      const saved=await settings.read();
      if(saved!==undefined)config=loadBackupConfig({...source,BACKUP_CHAT_ID:saved});
      invalid=!config;
      setupReadFailed=false;
    } catch {
      // If persisted settings cannot be read, never guess a destination or
      // accidentally use a stale environment channel for an automatic upload.
      setupReadFailed=true;
      invalid=true;
      if(config)config={...config,enabled:false};
      logger.warn?.('Database backup settings unavailable; configure the channel again.');
    }
  }
  async function setChannel(telegram,chatId,ownerId) {
    if(!settings)throw new Error('Backup settings storage is unavailable.');
    if(busy)throw new Error('A database operation is already running.');
    busy=true;
    let result;
    try {
      result=await validateBackupDestination(telegram,chatId,ownerId);
      const nextConfig=loadBackupConfig({...source,BACKUP_CHAT_ID:result.chatId});
      if(!nextConfig.enabled)throw new Error('Backup encryption is unavailable.');
      await settings.save(result.chatId,ownerId);
      stop();
      const changed=config?.chatId!==result.chatId;
      config=nextConfig;
      invalid=false;setupReadFailed=false;
      if(changed){lastSuccess=null;lastError=null;}
    } finally {busy=false;}
    start(telegram);
    return result;
  }
  async function testChannel(telegram,ownerId) {
    if(!config?.chatId||setupReadFailed)throw new Error('Set a backup channel first.');
    return validateBackupDestination(telegram,config.chatId,ownerId);
  }
  const dump=io.dump??dumpPostgres, restoreDb=io.restore??restorePostgres, download=io.download??downloadFile;
  async function catalog() { return config ? readCatalog(config.catalogPath) : []; }
  async function status() {
    const recent=(await catalog()).filter(r=>r.chatId===config?.chatId);
    return {chatId:config?.chatId||null,keyMode:config?.keyMode??null,enabled:config?.enabled===true, invalid, busy, active:config?.activeDatabase??'unknown', standbyConfigured:Boolean(config?.standbyUrl),
      lastSuccess:lastSuccess??recent[0]?.createdAt??null,lastError, intervalHours:config?config.intervalMs/3600000:null, backups:recent.length,lastRestore,lastRestoreError,history:recent.slice(0,5).map(r=>({createdAt:r.createdAt,source:r.source,totalBytes:r.totalBytes,parts:r.parts,manifestFileId:r.manifestFileId}))};
  }
const SAFE_BACKUP_ERROR_PREFIXES = /^(Backup destination must be a private channel\.|pg_dump unavailable|pg_dump failed \(exit |Unsupported PostgreSQL backup connection option|Database backup exceeds|Database authentication failed|Database not found|Database connection failed|Database connection limit or quota|Database user lacks permission|Built-in PostgreSQL snapshot failed|Telegram did not |No active database configured\.)/;

function safeBackupError(error) {
  const message = String(error?.message ?? '');
  if (SAFE_BACKUP_ERROR_PREFIXES.test(message)) return message;
  const code = String(error?.code ?? '').toUpperCase();
  if (code === 'ENOSPC') return 'Insufficient disk space for temporary backup files.';
  if (code === 'EACCES' || code === 'EROFS' || code === 'EPERM') return 'Temporary backup directory is not writable.';
  if (code === '28P01' || code === '28000') return 'Database authentication failed. Check DATABASE_URL credentials.';
  if (code === '3D000') return 'Database not found. Check the database name in DATABASE_URL.';
  if (['53100', '53200', '53300', '53400'].includes(code)) return 'Database connection limit or quota reached.';
  if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', '08001', '08006'].includes(code)) {
    return 'Database connection failed. Check host, network, SSL and database availability.';
  }
  const tgCode = Number(error?.response?.error_code ?? error?.code);
  if (tgCode === 403) return 'Backup channel permission denied. Ensure the main bot is an administrator with Post Messages permission.';
  if (tgCode === 400 && /chat not found|have no rights|not enough rights/i.test(String(error?.response?.description ?? message))) {
    return 'Backup channel permission denied. Ensure the main bot is an administrator with Post Messages permission.';
  }
  if (tgCode === 413) return 'Telegram rejected a backup chunk as too large.';
  if (tgCode === 429) return 'Telegram rate limited the backup upload. Try again shortly.';
  return 'Backup failed; check database client, quota, private channel permissions and disk space.';
}

async function backup(telegram) {
    if (!config?.enabled) throw new Error('Backup is not configured. Open /database to set the private backup channel.');
    if (busy) throw new Error('A database backup or restore is already running.');
    busy=true;
    const messageIds=[];
    let manifestPublished=false;
    try {
      const chat=await telegram.getChat(config.chatId);
      if (chat.type!=='channel' || chat.username || chat.active_usernames?.length) throw new Error('Backup destination must be a private channel.');
      const result=await temporary(async dir=>{
        const archive=join(dir,'database.dump'), encrypted=join(dir,'database.enc');
        const createdAt=new Date().toISOString(), backupId=randomUUID();
        const dumpResult=await dump(config.backupUrl,archive);
        const mode=dumpResult?.mode==='node-pg'?'node-pg':'pg_dump';
        if ((await stat(archive)).size+36 > MAX_BACKUP_BYTES) throw new Error('Database backup exceeds the 1 GiB encrypted archive limit.');
        await encryptArchive(archive,encrypted,config.key);
        await rm(archive,{force:true});
        const totalBytes=(await stat(encrypted)).size;
        const file=await open(encrypted,'r');
        const parts=[];
        try {
          for (let pos=0;pos<totalBytes;pos+=CHUNK_SIZE) {
            const size=Math.min(CHUNK_SIZE,totalBytes-pos), bytes=Buffer.alloc(size);
            let offset=0;
            while(offset<size){const read=await file.read(bytes,offset,size-offset,pos+offset); if(!read.bytesRead)throw new Error('Backup archive read incomplete.');offset+=read.bytesRead;}
            const index=parts.length+1;
            const sent=await telegram.sendDocument(config.chatId,{source:bytes,filename:'filestore-'+backupId+'-'+index+'.enc'},{caption:'FileStore encrypted backup '+backupId+' • part '+index+'/'+Math.ceil(totalBytes/CHUNK_SIZE)});
            if (sent.message_id)messageIds.push(sent.message_id);
            if (!sent.document?.file_id)throw new Error('Telegram did not return a backup file ID.');
            parts.push({fileId:sent.document.file_id,size,sha256:sha256(bytes)});
          }
        } finally { await file.close(); }
        const manifest=signManifest({version:1,backupId,createdAt,source:config.activeDatabase,totalBytes,parts},config.key);
        const sent=await telegram.sendDocument(config.chatId,{source:Buffer.from(JSON.stringify(manifest)),filename:'filestore-'+backupId+'.manifest.json'},
          {caption:'✅ FileStore backup complete\nSnapshot: '+createdAt+'\nSource: '+config.activeDatabase+'\nParts: '+parts.length+'\nKeep this manifest for recovery.'});
        if(sent.message_id)messageIds.push(sent.message_id);
        if(!sent.document?.file_id)throw new Error('Telegram did not confirm backup manifest.');
        manifestPublished=true;
        return {backupId,createdAt,totalBytes,parts:parts.length,manifestFileId:sent.document.file_id,messageIds,chatId:config.chatId,source:config.activeDatabase,mode};
      });
      lastSuccess=result.createdAt;lastError=null;
      try {
        const previous=await catalog();
        const all=[result,...previous].filter(x=>x.chatId===config.chatId);
        await writeCatalog(config.catalogPath,all.slice(0,5));
        // Bot API may refuse deletion of older channel messages. Never invalidate a
        // retained snapshot, and never treat retention failure as a backup failure.
        for(const old of all.slice(5)) for(const id of old.messageIds) await telegram.deleteMessage(config.chatId,id).catch(()=>{});
      } catch { logger.warn?.('Backup uploaded, but its local catalog could not be updated. Keep the Telegram manifest.'); }
      logger.info?.({parts:result.parts,bytes:result.totalBytes,mode:result.mode},'Encrypted PostgreSQL backup uploaded');
      return result;
    } catch(error) {
      if(!manifestPublished)for(const id of messageIds)await telegram.deleteMessage(config.chatId,id).catch(()=>{});
      const reason=safeBackupError(error);
      const rawCode=String(error?.response?.error_code??error?.code??'');
      const code=/^[A-Za-z0-9_]{1,16}$/.test(rawCode)?rawCode:undefined;
      logger.warn?.({reason,...(code?{code}:{})},'Encrypted PostgreSQL backup failed');
      lastError=reason;
      throw new Error(reason);
    } finally { busy=false; }
  }
  async function restore(telegram, manifestInput) {
    if(!config?.key||!config?.restoreUrl||!config?.primaryUrl)throw new Error('Configure encryption key, primary and distinct standby database first.');
    if(config.activeDatabase!=='primary')throw new Error('Restore refused while standby is active.');
    if(busy)throw new Error('A database backup or restore is already running.');
    busy=true;
    lastRestoreError=null;
    try {
      const manifest=validateManifest(manifestInput,config.key);
      return await temporary(async dir=>{
        const encrypted=join(dir,'database.enc'), archive=join(dir,'database.dump');
        await writeFile(encrypted,Buffer.alloc(0),{mode:0o600,flag:'wx'});
        for(const part of manifest.parts){
          const bytes=await download(telegram,part.fileId,part.size);
          if(bytes.length!==part.size||sha256(bytes)!==part.sha256)throw new Error('Encrypted backup chunk checksum failed.');
          await appendFile(encrypted,bytes);
        }
        await decryptArchive(encrypted,archive,config.key);
        await restoreDb(config,archive,manifest);
        lastRestore={backupId:manifest.backupId,createdAt:manifest.createdAt,restoredAt:new Date().toISOString()};
        return lastRestore;
      });
    } catch(error) { lastRestoreError='Restore failed. Verify the manifest, encryption key and empty standby database.'; throw error; }
    finally {busy=false;}
  }
  async function readManifest(telegram,fileId) {
    if(!/^[A-Za-z0-9_-]{1,1024}$/.test(fileId??''))throw new Error('Invalid Telegram manifest file ID.');
    const bytes=await download(telegram,fileId,MAX_MANIFEST_BYTES);
    const data=JSON.parse(bytes.toString('utf8'));
    if(!config?.key)throw new Error('Backup encryption key unavailable. Preserve the original key or bot token.');
    validateManifest(data,config.key);
    return data;
  }
  function start(telegram) {
    if(!config?.enabled||!stopped)return;
    stopped=false;
    function schedule(){if(stopped)return;const delay=config.intervalMs-Date.now()%config.intervalMs;timer=setTimeout(()=>{schedule();void tick();},delay);timer.unref?.();}
    async function tick(){if(stopped||busy)return;try{await backup(telegram);}catch{logger.warn?.('Scheduled PostgreSQL backup failed; manual retry available.');}}
    schedule();
    // First run provides a recovery point immediately if one is not already known.
    void catalog().then(entries=>{if(!stopped&&(!entries[0]||entries[0].chatId!==config.chatId||entries[0].source!==config.activeDatabase||Date.now()-Date.parse(entries[0].createdAt)>=config.intervalMs))void tick();});
  }
  function stop(){stopped=true;clearTimeout(timer);}
  return {status,backup,restore,readManifest,start,stop,initialize,setChannel,testChannel};
}
