import { BackupFailure } from '../src/database/backup-errors.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createBackupSettingsStore,readBackupChannelInput,validateBackupDestination } from '../src/database/backup-settings.js';
import { loadBackupConfig,deriveBackupKey } from '../src/database/backup-config.js';
import { registerDatabaseCommands } from '../src/database/backup-commands.js';

const token='123456789:abcdefghijklmnopqrstuvwxyzABCDEFG';
const channel='-1001234567890';
const base={BOT_TOKEN:token,DATABASE_URL:'postgresql://u:p@primary.example/db',BACKUP_DATABASE_URL:'postgresql://u:p@standby.example/db'};
test('stable encryption key from bot token, explicit key unchanged',()=>{
  const a=loadBackupConfig({...base,BACKUP_CHAT_ID:channel}),b=loadBackupConfig(base);
  assert.equal(a.enabled,true);
  assert.equal(a.keyMode,'bot-token');
  assert.equal(a.key.length,32);
  assert.deepEqual(a.key,b.key);
  assert.notDeepEqual(a.key,deriveBackupKey(token+'x'));
  const key='ab'.repeat(32);
  assert.equal(loadBackupConfig({...base,BACKUP_ENCRYPTION_KEY:key}).key.toString('hex'),key);
});
test('channel ID and forwarded channel post supported',()=>{
  assert.equal(readBackupChannelInput({text:channel}),channel);
  assert.equal(readBackupChannelInput({forward_origin:{type:'channel',chat:{type:'channel',id:Number(channel)}}}),channel);
  assert.equal(readBackupChannelInput({forward_from_chat:{type:'channel',id:Number(channel)}}),channel);
  assert.equal(readBackupChannelInput({text:'@public'}),null);
});
test('private channel, bot posting permission and configuring owner checked',async()=>{
  const telegram={getChat:async()=>({type:'channel',title:'Backup'}),getMe:async()=>({id:12}),getChatMember:async(_,id)=>id===12?{status:'administrator',can_post_messages:true,can_delete_messages:false}:{status:'creator'}};
  assert.deepEqual(await validateBackupDestination(telegram,channel,42),{chatId:channel,title:'Backup',canDelete:false});
  await assert.rejects(validateBackupDestination({...telegram,getChat:async()=>({type:'channel',username:'public'})},channel,42),/private Telegram channel/);
  await assert.rejects(validateBackupDestination({...telegram,getChatMember:async()=>({status:'member'})},channel,42),/permission to post/);
  await assert.rejects(validateBackupDestination({...telegram,getChatMember:async(_,id)=>id===12?{status:'administrator',can_post_messages:true}:{status:'member'}},channel,42),/administrator of the backup channel/);
});
test('settings persist only channel ID, never token or key',async()=>{
  let saved;
  const store=createBackupSettingsStore({query:async(sql,args)=>{
    if(sql.startsWith('SELECT'))return {rows:saved?[{value:{chatId:saved}}]:[]};
    assert.deepEqual(args,[channel,42]);
    assert.match(sql,/ON CONFLICT\(key\)/);
    saved=args[0];return {rows:[]};
  }});
  assert.equal(await store.read(),undefined);
  await store.save(channel,42);
  assert.equal(await store.read(),channel);
});
test('channel setup actions reject non-owner and support forwarded post',async()=>{
  const actions=new Map(),commands=new Map(),handlers=new Map();
  const bot={action:(p,fn)=>actions.set(p,fn),command:(p,fn)=>{for(const k of [].concat(p))commands.set(k,fn)},on:(p,fn)=>handlers.set(p,fn)};
  let writes=0,replies=[],alert=false;
  const service={setChannel:async(_,id,owner)=>{writes++;assert.equal(id,channel);assert.equal(owner,42);return {title:'Backup',chatId:id,canDelete:true}},status:async()=>({active:'primary',chatId:channel,enabled:true,keyMode:'bot-token',standbyConfigured:true,busy:false,intervalHours:24,backups:0})};
  registerDatabaseCommands(bot,{adminIds:[42]},service);
  const ctx={chat:{type:'private'},from:{id:42},reply:async text=>{replies.push(text)},telegram:{}};
  await actions.get('db:set')({...ctx,from:{id:7},callbackQuery:{},answerCbQuery:async(_text,o)=>{alert=o.show_alert}});
  assert.equal(alert,true);assert.equal(writes,0);
  await actions.get('db:set')(ctx);
  await handlers.get('message')({...ctx,message:{forward_origin:{type:'channel',chat:{type:'channel',id:Number(channel)}}}},async()=>{throw Error('prompt not consumed')});
  assert.equal(writes,1);assert.match(replies.join(' '),/Backup channel saved/);
  let nextCalled=false;
  await handlers.get('message')({...ctx,message:{text:'ordinary text'}},async()=>{nextCalled=true});
  assert.equal(nextCalled,true);
});

test('backup command surfaces safe specific failure reasons and built-in Node format notice',async()=>{
  const actions=new Map(),commands=new Map();
  const bot={action:(p,fn)=>actions.set(p,fn),command:(p,fn)=>{for(const k of [].concat(p))commands.set(k,fn)},on:()=>{}};
  let mode='fail-safe';
  const replies=[];
  const service={
    status:async()=>({active:'primary',chatId:channel,enabled:true,keyMode:'bot-token',standbyConfigured:true,busy:false,intervalHours:24,backups:0}),
    backup:async()=>{
      if(mode==='fail-safe')throw new BackupFailure('DATABASE_AUTH','Database authentication failed. Check DATABASE_URL credentials.');
      if(mode==='fail-raw')throw new Error('postgresql://admin:leakedsecret@db.internal/prod');
      return {createdAt:'2027-01-01T00:00:00Z',parts:1,manifestFileId:'mf_123',mode:'node-pg'};
    },
  };
  registerDatabaseCommands(bot,{adminIds:[42]},service);
  const ctx={chat:{type:'private'},from:{id:42},reply:async text=>{replies.push(text)},telegram:{},answerCbQuery:async()=>{}};

  await actions.get('db:backup')(ctx);
  await new Promise(r=>setTimeout(r,20));
  assert.match(replies.at(-1),/Database authentication failed/);

  mode='fail-raw';
  await commands.get('backup')(ctx);
  await new Promise(r=>setTimeout(r,20));
  assert.doesNotMatch(replies.at(-1),/leakedsecret|db\.internal/);
  assert.match(replies.at(-1),/Backup failed/);

  mode='ok-node';
  await commands.get('backup')(ctx);
  await new Promise(r=>setTimeout(r,20));
  assert.match(replies.at(-1),/Built-in Node PostgreSQL snapshot/);
});
