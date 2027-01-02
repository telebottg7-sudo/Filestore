import 'dotenv/config';
import { readFile, stat } from 'node:fs/promises';
import { Telegraf } from 'telegraf';
import { createBackupService } from './backup-service.js';
import { getMainBotToken } from '../config/env-names.js';
import { normalizeSecret } from '../utils/validation.js';
import { MAX_MANIFEST_BYTES } from './backup-crypto.js';

async function main(){
  const [command,source,confirmation]=process.argv.slice(2);
  const service=createBackupService(process.env,{info(){},warn(){}});
  if(command==='status'){console.log(JSON.stringify(await service.status(),null,2));return;}
  const token=normalizeSecret(getMainBotToken(process.env));
  if(!token)throw new Error('BOT_TOKEN (or MAIN_BOT_TOKEN) is required.');
  const telegram=new Telegraf(token).telegram;
  if(command==='backup'){
    const result=await service.backup(telegram);
    console.log(JSON.stringify({snapshot:result.createdAt,parts:result.parts,manifestFileId:result.manifestFileId},null,2));
    return;
  }
  if(command==='restore'){
    if(!source||confirmation!=='CONFIRM')throw new Error('Usage: npm run db:restore -- <manifest.json or telegram file ID> CONFIRM');
    let manifest;
    if(source.endsWith('.json')){
      if((await stat(source)).size>MAX_MANIFEST_BYTES)throw new Error('Manifest too large.');
      manifest=JSON.parse(await readFile(source,'utf8'));
    }else manifest=await service.readManifest(telegram,source);
    const result=await service.restore(telegram,manifest);
    console.log('Standby restored from '+result.createdAt+'. Stop FileStore and set DATABASE_ACTIVE=standby before restart. Reconcile newer transactions first.');
    return;
  }
  throw new Error('Use backup, restore or status.');
}
main().catch(()=>{console.error('Database operation failed. Check configuration, PostgreSQL client, empty standby, manifest and encryption key. Restore requires the explicit CONFIRM argument.');process.exitCode=1;});
