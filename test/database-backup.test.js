import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,writeFile,readFile,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { encryptArchive,decryptArchive,signManifest,validateManifest,sha256 } from '../src/database/backup-crypto.js';
import { selectDatabase,loadBackupConfig } from '../src/database/backup-config.js';
import { createBackupService } from '../src/database/backup-service.js';
import { pgToolEnvironment,requireRestoredStandby,dumpPostgres } from '../src/database/backup-postgres.js';
import { detectBackupFormat,dumpPostgresWithNode,restorePostgresWithNode,quoteIdent,NODE_BACKUP_MAGIC,PG_DUMP_MAGIC } from '../src/database/backup-node.js';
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

test('dumpPostgres falls back to built-in Node snapshot only when pg_dump is missing (ENOENT)',async()=>{
  let nodeCalled=0;
  const enoent=new Error('pg_dump unavailable; install a compatible PostgreSQL client.');
  enoent.code='ENOENT';
  const result=await dumpPostgres(primary,'/tmp/unused.dump',{
    runPgTool:async()=>{throw enoent;},
    dumpPostgresWithNode:async()=>{nodeCalled++;return {mode:'node-pg',tables:4,rows:10};},
  });
  assert.equal(nodeCalled,1);
  assert.equal(result.mode,'node-pg');

  nodeCalled=0;
  await assert.rejects(dumpPostgres(primary,'/tmp/unused.dump',{
    runPgTool:async()=>{throw new Error('pg_dump failed (exit 1). Check the database, client version, connection and credentials.');},
    dumpPostgresWithNode:async()=>{nodeCalled++;return {mode:'node-pg'};},
  }),/pg_dump failed \(exit 1\)/);
  assert.equal(nodeCalled,0);
});

test('built-in Node snapshot dump/restore round-trips schema, sequences, raw text rows, constraints, indexes, and rolls back on error',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fs-node-backup-'));
  try{
    const dumpFile=join(dir,'snapshot.dump');
    const pgFile=join(dir,'custom.dump');
    await writeFile(pgFile,Buffer.concat([PG_DUMP_MAGIC,Buffer.from('data')]));
    assert.equal(await detectBackupFormat(pgFile),'pg_dump');

    assert.equal(quoteIdent('weird"name'),'"weird""name"');
    assert.throws(()=>quoteIdent('bad\0name'),/Invalid PostgreSQL identifier/);

    let fetched=false;
    const dumpClient={
      query:async(input)=>{
        const sql=typeof input==='string'?input:input.text;
        if(sql.startsWith('BEGIN')||sql.startsWith('SET LOCAL')||sql==='COMMIT'||sql==='ROLLBACK'||sql.startsWith('DECLARE ')||sql.startsWith('CLOSE '))return {rows:[]};
        if(sql==='SHOW server_version')return {rows:[{server_version:'16.4'}]};
        if(sql.includes('FROM pg_namespace'))return {rows:[{nspname:'app'}]};
        if(sql.includes('FROM pg_sequences'))return {rows:[
          {schemaname:'public',sequencename:'users_id_seq',data_type:'bigint',start_value:'1',min_value:'1',max_value:'9223372036854775807',increment_by:'1',cycle:false,cache_size:'1',owner_schema:'public',owner_table:'users',owner_column:'id'},
        ]};
        if(sql.includes('last_value::text AS last_value'))return {rows:[{last_value:'7',is_called:true}]};
        if(sql.includes("c.relkind = 'r'"))return {rows:[
          {schema:'public',name:'users',oid:101},
          {schema:'public',name:'orders',oid:102},
          {schema:'public',name:'filestore_recovery_marker',oid:999},
        ]};
        if(sql.includes('FROM pg_attribute'))return {rows:[
          {name:'id',type:'bigint',not_null:true,default_expr:"nextval('public.users_id_seq'::regclass)",identity:'',generated:''},
          {name:'meta',type:'jsonb',not_null:false,default_expr:null,identity:'',generated:''},
          {name:'blob',type:'bytea',not_null:false,default_expr:null,identity:'',generated:''},
        ]};
        if(sql.startsWith('FETCH ')){
          if(fetched)return {rows:[]};
          fetched=true;
          return {rows:[['7','{"ok":true}','\\x89504e47']]};
        }
        if(sql.includes('FROM pg_constraint'))return {rows:[
          {schema:'public',table_name:'orders',name:'orders_user_fk',contype:'f',def:'FOREIGN KEY (user_id) REFERENCES public.users(id)'},
          {schema:'public',table_name:'users',name:'users_pkey',contype:'p',def:'PRIMARY KEY (id)'},
        ]};
        if(sql.includes('FROM pg_index'))return {rows:[
          {schema:'public',table_name:'users',index_name:'users_meta_idx',def:'CREATE INDEX users_meta_idx ON public.users USING btree (meta)'},
        ]};
        return {rows:[]};
      },
    };
    const meta=await dumpPostgresWithNode(primary,dumpFile,{client:dumpClient});
    assert.equal(meta.mode,'node-pg');
    assert.equal(meta.tables,2);
    assert.equal(meta.rows,1);
    assert.equal(await detectBackupFormat(dumpFile),'node-pg');
    const raw=await readFile(dumpFile);
    assert.deepEqual(raw.subarray(0,NODE_BACKUP_MAGIC.length),NODE_BACKUP_MAGIC);

    const executed=[];
    const restoreClient={
      query:async(sql,params)=>{executed.push({sql:String(sql),params});return {rows:[]};},
    };
    await restorePostgresWithNode(restoreClient,dumpFile);
    assert.equal(executed[0].sql,'BEGIN');
    assert.equal(executed.at(-1).sql,'COMMIT');
    assert.ok(executed.some(e=>e.sql.includes('CREATE SCHEMA IF NOT EXISTS "app"')));
    assert.ok(executed.some(e=>e.sql.includes('CREATE SEQUENCE "public"."users_id_seq"')));
    assert.ok(!executed.some(e=>e.sql.includes('filestore_recovery_marker')));
    const insertIdx=executed.findIndex(e=>e.sql.includes('INSERT INTO "public"."users"'));
    assert.ok(insertIdx>0);
    assert.deepEqual(executed[insertIdx].params,['7','{"ok":true}','\\x89504e47']);
    const pkIdx=executed.findIndex(e=>e.sql.includes('ADD CONSTRAINT "users_pkey"'));
    const fkIdx=executed.findIndex(e=>e.sql.includes('ADD CONSTRAINT "orders_user_fk"'));
    const idxPos=executed.findIndex(e=>e.sql.includes('CREATE INDEX users_meta_idx'));
    assert.ok(pkIdx>insertIdx && fkIdx>pkIdx && idxPos>fkIdx);
    const setval=executed.find(e=>e.sql.includes('SELECT setval'));
    assert.deepEqual(setval.params,['"public"."users_id_seq"','7',true]);

    // Verify rollback when restore hits a database error
    const rollbackLog=[];
    const failingClient={
      query:async(sql)=>{rollbackLog.push(String(sql));if(String(sql).startsWith('CREATE TABLE'))throw new Error('boom');return {rows:[]};},
    };
    await assert.rejects(restorePostgresWithNode(failingClient,dumpFile),/Standby restore failed while applying/);
    assert.ok(rollbackLog.includes('ROLLBACK'));
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('backup service logs and surfaces sanitized specific errors without leaking secrets or DSNs',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'fs-error-test-'));
  try{
    const warnings=[];
    const logger={info(){},warn:(obj,msg)=>{warnings.push({obj,msg});}};
    const telegram={getChat:async()=>({type:'channel'}),sendDocument:async()=>{throw Object.assign(new Error('403 Forbidden: '+primary),{response:{error_code:403,description:'Forbidden'}});},deleteMessage:async()=>{}};

    const permService=createBackupService({...source,DATABASE_BACKUP_CATALOG:join(dir,'c1.json')},logger,{
      dump:async(_,file)=>{await writeFile(file,'ok');return {mode:'node-pg'};},
    });
    await assert.rejects(permService.backup(telegram),/Backup channel permission denied/);
    assert.doesNotMatch((await permService.status()).lastError,/secret|ep-sample-pooler/);
    assert.ok(warnings.some(w=>w.obj?.code==='403' && !JSON.stringify(w).includes('secret')));

    const dumpService=createBackupService({...source,DATABASE_BACKUP_CATALOG:join(dir,'c2.json')},logger,{
      dump:async()=>{throw new Error('Unsupported PostgreSQL backup connection option: use a direct database URL.');},
    });
    await assert.rejects(dumpService.backup({getChat:async()=>({type:'channel'})}),/Unsupported PostgreSQL backup connection option/);

    const secretService=createBackupService({...source,DATABASE_BACKUP_CATALOG:join(dir,'c3.json')},logger,{
      dump:async()=>{throw new Error('password authentication failed for postgresql://test:supersecret@db.internal/prod');},
    });
    await assert.rejects(secretService.backup({getChat:async()=>({type:'channel'})}),err=>{
      assert.doesNotMatch(err.message,/supersecret|db\.internal|postgresql:/);
      assert.match(err.message,/Backup failed;/);
      return true;
    });

    const okService=createBackupService({...source,DATABASE_BACKUP_CATALOG:join(dir,'c4.json')},logger,{
      dump:async(_,file)=>{await writeFile(file,'ok');return {mode:'node-pg'};},
    });
    const okResult=await okService.backup({
      getChat:async()=>({type:'channel'}),
      sendDocument:async(_c,f)=>({message_id:1,document:{file_id:'f_'+f.filename.slice(-4)}}),
      deleteMessage:async()=>{},
    });
    assert.equal(okResult.mode,'node-pg');
  }finally{await rm(dir,{recursive:true,force:true});}
});
