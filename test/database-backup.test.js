import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,writeFile,readFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { encryptArchive,decryptArchive,signManifest,validateManifest,sha256 } from '../src/database/backup-crypto.js';
import { selectDatabase,loadBackupConfig } from '../src/database/backup-config.js';
import { createBackupService } from '../src/database/backup-service.js';
import { pgToolEnvironment,requireRestoredStandby } from '../src/database/backup-postgres.js';
import { loadConfig } from '../src/config/env.js';

const primary='postgresql://test:secret@ep-sample-pooler.example.org/neondb?sslmode=require&channel_binding=require';
const standby='postgresql://test:secret@ep-other.example.org/neondb?sslmode=require';
const source={DATABASE_URL:primary,STANDBY_DATABASE_URL:standby,BACKUP_CHAT_ID:'-100123456789',BACKUP_ENCRYPTION_KEY:'ab'.repeat(32)};
test('explicit standby selection and matching direct URL guards',()=>{
  assert.equal(selectDatabase(source).databaseUrl,primary);
  assert.equal(selectDatabase({...source,DATABASE_ACTIVE:'standby'}).databaseUrl,standby);
  assert.throws(()=>selectDatabase({...source,STANDBY_DATABASE_URL:primary.replace('-pooler','')}),/different/);
  assert.throws(()=>loadBackupConfig({...source,DATABASE_BACKUP_URL:standby}),/does not match/);
  assert.throws(()=>loadBackupConfig({...source,BACKUP_ENCRYPTION_KEY:'bad'}),/64 hexadecimal/);
  const cfg=loadConfig({...source,DATABASE_ACTIVE:'standby',MAIN_BOT_TOKEN:'test',ADMIN_IDS:'123'});
  assert.equal(cfg.databaseUrl,standby);
});
test('pg tooling credentials use environment rather than a URL argument',()=>{
  const env=pgToolEnvironment(primary);
  assert.equal(env.PGDATABASE,'neondb');assert.equal(env.PGUSER,'test');
  assert.equal(env.PGPASSWORD,'secret');assert.equal(env.PGSSLMODE,'require');
  assert.equal(env.PGCHANNELBINDING,'require');
});
test('encrypted archive round trip and wrong-key or modified ciphertext rejection',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fs-backup-test-'));
  try{
    const key=randomBytes(32),plain=join(dir,'plain'),enc=join(dir,'enc'),out=join(dir,'out');
    const fixture=randomBytes(12345);
    await writeFile(plain,fixture);await encryptArchive(plain,enc,key);
    await decryptArchive(enc,out,key);assert.deepEqual(await readFile(out),fixture);
    await assert.rejects(decryptArchive(enc,join(dir,'wrong'),randomBytes(32)),/authentication/);
    const bytes=await readFile(enc);bytes[30]^=1;await writeFile(enc,bytes);
    await assert.rejects(decryptArchive(enc,join(dir,'tampered'),key),/authentication/);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('manifest authentication covers the signed ordered chunk metadata',()=>{
  const key=randomBytes(32),data=Buffer.alloc(40);
  const m=signManifest({version:1,backupId:'12345678-1234-1234-1234-123456789abc',createdAt:'2027-01-01T00:00:00Z',source:'primary',totalBytes:40,parts:[{fileId:'mock_file',size:40,sha256:sha256(data)}]},key);
  assert.equal(validateManifest(m,key).totalBytes,40);
  assert.throws(()=>validateManifest({...m,parts:[{...m.parts[0],fileId:'other_file'}]},key),/authentication/);
  assert.throws(()=>validateManifest(m,randomBytes(32)),/authentication/);
});
test('backup with mocked Telegram publishes manifest last and restores authenticated chunks',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fs-service-test-'));
  try{
    const fixture=randomBytes(17*1024*1024);
    const uploaded=new Map();const order=[];let restored=false;
    const telegram={getChat:async()=>({type:'channel'}),sendDocument:async(_chat,file)=>{
      const id='file_'+(uploaded.size+1);uploaded.set(id,Buffer.from(file.source));order.push(file.filename);return {message_id:uploaded.size,document:{file_id:id}};
    },deleteMessage:async()=>{}};
    const service=createBackupService({...source,DATABASE_BACKUP_CATALOG:join(dir,'catalog.json')},{info(){},warn(){}},{
      dump:async(_,file)=>writeFile(file,fixture),
      restore:async(_,file)=>{assert.deepEqual(await readFile(file),fixture);restored=true;},
      download:async(_,id)=>uploaded.get(id)
    });
    const result=await service.backup(telegram);
    assert.equal(result.parts,2);assert.match(order.at(-1),/\.manifest\.json$/);
    const manifest=await service.readManifest(telegram,result.manifestFileId);
    await service.restore(telegram,manifest);assert.equal(restored,true);
    const part=uploaded.get(manifest.parts[0].fileId);part[0]^=1;
    await assert.rejects(service.restore(telegram,manifest),/checksum/);
    assert.equal((await service.status()).backups,1);
  }finally{await rm(dir,{recursive:true,force:true});}
});
test('standby startup fails closed without restored tables and marker',async()=>{
  await assert.rejects(requireRestoredStandby({query:async()=>({rows:[{marker:null}]})}),/not restored/);
  await requireRestoredStandby({query:async sql=>({rows:[sql.includes('to_regclass')?{marker:'m',users:'u',payments:'p',migrations:'s'}:{backup_id:'backup'}]})});
});

test('bot-configured channel survives a service restart and is validated before save',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fs-settings-test-'));
  try {
    const token='123456789:abcdefghijklmnopqrstuvwxyzABCDEFG';
    const channel='-1001234567890';let saved,wrongWrites=0;
    const settings={read:async()=>saved,save:async(id,user)=>{assert.equal(user,42);saved=id}};
    const env={BOT_TOKEN:token,DATABASE_URL:primary,BACKUP_DATABASE_URL:standby,DATABASE_BACKUP_CATALOG:join(dir,'catalog.json')};
    const telegram={getChat:async()=>({type:'channel',title:'Backup'}),getMe:async()=>({id:12}),getChatMember:async(_,id)=>id===12?{status:'administrator',can_post_messages:true}:{status:'creator'}};
    const service=createBackupService(env,{info(){},warn(){}},{settings,dump:async()=>{wrongWrites++}});
    await service.initialize();
    await assert.rejects(service.setChannel({...telegram,getChat:async()=>({type:'channel',username:'public'})},channel,42),/private/);
    assert.equal(saved,undefined);
    await service.setChannel(telegram,channel,42);
    service.stop();
    assert.equal(saved,channel);
    const restarted=createBackupService(env,{info(){},warn(){}},{settings});
    await restarted.initialize();
    const status=await restarted.status();
    assert.equal(status.chatId,channel);assert.equal(status.enabled,true);assert.equal(status.keyMode,'bot-token');
    assert.equal(wrongWrites,0);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('failed backup exposes only safe stage diagnostics and status',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fs-diag-test-'));
  try{
    const {pgFailure}=await import('../src/database/backup-errors.js');
    const service=createBackupService({...source,DATABASE_BACKUP_CATALOG:join(dir,'catalog.json')},{warn(){},info(){}},{dump:async()=>{throw pgFailure('pg_dump','password authentication failed for secret','exit')}});
    await assert.rejects(service.backup({getChat:async()=>({type:'channel'})}),/authentication failed/);
    const status=await service.status();
    assert.match(status.lastError,/authentication failed/);assert.doesNotMatch(status.lastError,/secret/);
    assert.equal(status.busy,false);assert.equal(status.backups,0);
  }finally{await rm(dir,{recursive:true,force:true});}
});
