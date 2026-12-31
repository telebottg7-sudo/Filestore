import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createBackupService} from '../src/database/backup-service.js';
import {requireRestoredStandby} from '../src/database/backup-postgres.js';

test('real PostgreSQL encrypted backup, empty standby recovery, and refusal to overwrite', {skip:!process.env.BACKUP_TEST_PRIMARY_URL||!process.env.BACKUP_TEST_STANDBY_URL}, async()=>{
  const primaryUrl=process.env.BACKUP_TEST_PRIMARY_URL,standbyUrl=process.env.BACKUP_TEST_STANDBY_URL;
  const primary=new pg.Client({connectionString:primaryUrl}),standby=new pg.Client({connectionString:standbyUrl});
  const dir=await mkdtemp(join(tmpdir(),'fs-real-backup-'));
  const chunks=new Map();
  const telegram={getChat:async()=>({type:'channel'}),sendDocument:async(_,file)=>{const id='f_'+(chunks.size+1);chunks.set(id,Buffer.from(file.source));return {message_id:chunks.size,document:{file_id:id}};},deleteMessage:async()=>{}};
  try{
    await primary.connect();await standby.connect();
    await primary.query("CREATE TABLE public.users(id BIGINT PRIMARY KEY); CREATE TABLE public.files(id BIGINT PRIMARY KEY); CREATE TABLE public.payment_transactions(id BIGINT PRIMARY KEY,amount INTEGER); CREATE TABLE public.schema_migrations(version TEXT PRIMARY KEY); INSERT INTO public.users VALUES(1); INSERT INTO public.files VALUES(2); INSERT INTO public.payment_transactions VALUES(3,12345); INSERT INTO public.schema_migrations VALUES('test');");
    await assert.rejects(requireRestoredStandby(standby),/not restored/);
    const service=createBackupService({DATABASE_URL:primaryUrl,STANDBY_DATABASE_URL:standbyUrl,BACKUP_CHAT_ID:'-100123456789',BACKUP_ENCRYPTION_KEY:'cd'.repeat(32),DATABASE_BACKUP_CATALOG:join(dir,'catalog.json')},{info(){},warn(){}},{download:async(_,id)=>chunks.get(id)});
    const backup=await service.backup(telegram);
    const manifest=await service.readManifest(telegram,backup.manifestFileId);
    await service.restore(telegram,manifest);
    await requireRestoredStandby(standby);
    const row=await standby.query('SELECT amount FROM payment_transactions WHERE id=3');
    assert.equal(row.rows[0].amount,12345);
    await assert.rejects(service.restore(telegram,manifest),/not empty/);
    assert.equal((await primary.query('SELECT amount FROM payment_transactions WHERE id=3')).rows[0].amount,12345);
  }finally{await primary.end().catch(()=>{});await standby.end().catch(()=>{});await rm(dir,{recursive:true,force:true});}
});
