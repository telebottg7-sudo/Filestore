import { isAdmin } from '../bot/admin-guard.js';

export function registerDatabaseCommands(bot, config, service) {
  const guard=handler=>async ctx=>{
    if(ctx.chat?.type!=='private'||!isAdmin(ctx.from?.id,config.adminIds))return ctx.reply('🔒 Database controls are restricted to platform owners in private chat.');
    return handler(ctx);
  };
  const replyStatus=async ctx=>{
    const s=await service.status();
    return ctx.reply([
      '🗄️ FILESTORE · DATABASE RECOVERY',
      '━━━━━━━━━━━━━━━━━━',
      'Active database: '+s.active.toUpperCase(),
      'Telegram backups: '+(s.enabled?'Enabled':s.invalid?'Invalid configuration':'Not configured'),
      'Standby: '+(s.standbyConfigured?'Configured (restore required before activation)':'Not configured'),
      'Status: '+(s.busy?'Operation running':'Idle'),
      'Backup interval: '+(s.intervalHours??'—')+' hours',
      'Last successful backup: '+(s.lastSuccess??'None known locally'),
      'Local catalog: '+s.backups+' snapshots',
      ...(s.lastError?[s.lastError]:[]),
      '',
      '/backup — Create encrypted backup',
      '/restore — Reply to a backup manifest to inspect it',
      '/dbswitch — Standby activation steps',
    ].join('\n'));
  };
  bot.command(['database','dbstatus'],guard(replyStatus));
  bot.command('backup',guard(async ctx=>{
    const s=await service.status();
    if(!s.enabled)return ctx.reply('Set BACKUP_CHAT_ID and BACKUP_ENCRYPTION_KEY, then redeploy.');
    if(s.busy)return ctx.reply('A database operation is already running.');
    await ctx.reply('🔐 Preparing encrypted PostgreSQL backup. The manifest will be posted in your backup channel.');
    void service.backup(ctx.telegram).then(result=>ctx.reply('✅ Backup completed\nSnapshot: '+result.createdAt+'\nParts: '+result.parts+'\nManifest file ID:\n'+result.manifestFileId)).catch(()=>ctx.reply('❌ Backup failed. Check the private channel, PostgreSQL client, disk and quota.')).catch(()=>{});
  }));
  bot.command('restore',guard(async ctx=>{
    const doc=ctx.message?.reply_to_message?.document;
    if(!doc?.file_id||!doc.file_name?.endsWith('.manifest.json')) return ctx.reply('Reply to the encrypted backup manifest document with /restore to inspect it.');
    let manifest;
    try{manifest=await service.readManifest(ctx.telegram,doc.file_id);}catch{return ctx.reply('❌ Manifest validation failed. Check your original backup encryption key and file.');}
    const confirmed=(ctx.message.text??'').trim().split(/\s+/)[1]==='CONFIRM';
    if(!confirmed)return ctx.reply('Verified snapshot: '+manifest.createdAt+'\nSource: '+manifest.source+'\nParts: '+manifest.parts.length+'\n\nRestore only into a fresh, separate standby database. Data after the snapshot will not be present. Reply to the same manifest with /restore CONFIRM to proceed.');
    if((await service.status()).busy)return ctx.reply('A database operation is already running.');
    await ctx.reply('Restoring authenticated backup to the empty standby database. Primary stays unchanged.');
    void service.restore(ctx.telegram,manifest).then(result=>ctx.reply('✅ Standby restored from '+result.createdAt+'. Stop the running FileStore instance, then follow /dbswitch. Reconcile any payments and deliveries newer than the snapshot before serving users.')).catch(()=>ctx.reply('❌ Restore failed or standby is not empty. The primary was not modified. Do not activate an unsuccessful restore.')).catch(()=>{});
  }));
  bot.command('dbswitch',guard(async ctx=>{
    const s=await service.status();
    return ctx.reply('🛠️ STANDBY ACTIVATION\n\nCurrent: '+s.active+'\n1. Restore an authenticated snapshot to a fresh BACKUP_DATABASE_URL (or STANDBY_DATABASE_URL).\n2. Stop the current FileStore deployment.\n3. Set DATABASE_ACTIVE=standby in hosting environment variables and restart.\n4. Verify health and reconcile any missing payments/deliveries.\n\nNo live or automatic switch is performed. Startup refuses a standby without a completed recovery marker. Do not switch back to the old primary without reconciliation.');
  }));
}
