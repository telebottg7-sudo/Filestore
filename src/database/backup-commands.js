import { isAdmin } from '../bot/admin-guard.js';
import { readBackupChannelInput } from './backup-settings.js';

export function registerDatabaseCommands(bot, config, service) {
  const pending=new Map();
  const allowed=ctx=>ctx.chat?.type==='private'&&isAdmin(ctx.from?.id,config.adminIds);
  const guard=handler=>async ctx=>{
    if(!allowed(ctx)){
      if(ctx.callbackQuery)return ctx.answerCbQuery('Only platform owners in private chat.',{show_alert:true});
      return ctx.reply('🔒 Database controls are restricted to platform owners in private chat.');
    }
    return handler(ctx);
  };
  const ack=async ctx=>{if(ctx.callbackQuery)await ctx.answerCbQuery().catch(()=>{});};
  const key=ctx=>String(ctx.from?.id);
  const menuKeyboard=s=>({inline_keyboard:[
    [{text:s.chatId?'✏ Change backup channel':'➕ Set backup channel',callback_data:'db:set'}],
    [{text:'🧪 Test channel',callback_data:'db:test'},{text:'📦 Backup now',callback_data:'db:backup'}],
    [{text:'↻ Refresh',callback_data:'db:menu'},{text:'← Main menu',callback_data:'cc:home'}],
  ]});
  const replyStatus=async ctx=>{
    pending.delete(key(ctx));
    await ack(ctx);
    const s=await service.status();
    const lines=[
      '🗄️ FILESTORE · DATABASE RECOVERY',
      '━━━━━━━━━━━━━━━━━━',
      'Active database: '+s.active.toUpperCase(),
      'Telegram backups: '+(s.enabled?'🟢 Enabled':s.invalid?'⚠️ Invalid configuration':'⚪ Not configured'),
      'Backup channel: '+(s.chatId??'Not set'),
      'Encryption: '+(s.keyMode==='configured'?'Independent key':s.keyMode==='bot-token'?'Derived from main bot token':'Not configured'),
      'Standby: '+(s.standbyConfigured?'Configured (restore required before activation)':'Not configured'),
      'Status: '+(s.busy?'Operation running':'Idle'),
      'Backup interval: '+(s.intervalHours??'—')+' hours',
      'Last successful backup: '+(s.lastSuccess??'None known locally'),
      'Local catalog: '+s.backups+' snapshots',
      ...(s.lastError?[s.lastError]:[]),
      '',
      '/restore — Reply to a backup manifest to inspect it',
      '/dbswitch — Standby activation steps',
    ];
    const extra={reply_markup:menuKeyboard(s)};
    if(ctx.callbackQuery&&ctx.editMessageText){
      try{return await ctx.editMessageText(lines.join('\n'),extra);}catch(error){
        if(String(error?.description??error?.message).includes('message is not modified'))return;
      }
    }
    return ctx.reply(lines.join('\n'),extra);
  };
  const prompt=async ctx=>{
    await ack(ctx);
    // Expire old prompts and bound storage to the owner list.
    for(const [id,expires] of pending)if(expires<=Date.now())pending.delete(id);
    pending.set(key(ctx),Date.now()+5*60_000);
    return ctx.reply('📢 Set private backup channel\n━━━━━━━━━━━━━━━━━━\n1. Add the main bot as channel administrator (Post Messages permission).\n2. Forward any post from the private channel here, or send its numeric -100… channel ID.\n\nBackups are encrypted. Setup is saved automatically.',{reply_markup:{inline_keyboard:[[{text:'Cancel',callback_data:'db:menu'}]]}});
  };
  const safeError=error=>{
    const message=String(error?.message??'');
    return /^(Send a private|Choose a private|Add the main bot|You must be an administrator|Could not access the channel|A database operation|Set a backup channel|Backup encryption)/.test(message)?message:'Could not save or test the backup settings. Check the channel and database connection.';
  };
  const saveChannel=async(ctx,chatId)=>{
    if(!chatId)return ctx.reply('Send a valid -100… channel ID or forward an original channel post.');
    try {
      const result=await service.setChannel(ctx.telegram,chatId,ctx.from.id);
      pending.delete(key(ctx));
      await ctx.reply([
        '✅ Backup channel saved',
        result.title+' ('+result.chatId+')',
        result.canDelete?'Bot can post and delete backup messages.':'Bot can post. Enable Delete Messages for automatic retention cleanup.',
        'Automatic backups are enabled. No redeploy needed.',
      ].join('\n'));
      return replyStatus(ctx);
    } catch(error){return ctx.reply('⚠️ '+safeError(error));}
  };
  bot.command(['database','dbstatus'],guard(replyStatus));
  bot.action('db:menu',guard(replyStatus));
  bot.action('db:set',guard(prompt));
  bot.action('db:test',guard(async ctx=>{
    await ack(ctx);
    try{const result=await service.testChannel(ctx.telegram,ctx.from.id);return ctx.reply('✅ '+result.title+' ('+result.chatId+') — private channel and posting permission verified.'+(result.canDelete?'':' Enable Delete Messages for retention cleanup.'));}
    catch(error){return ctx.reply('⚠️ '+safeError(error));}
  }));
  bot.command('setbackup',guard(async ctx=>{
    const id=String(ctx.message?.text??'').trim().split(/\s+/)[1];
    if(!id)return prompt(ctx);
    return saveChannel(ctx,readBackupChannelInput({text:id}));
  }));
  // Registered before control-center and media-ingest handlers. Only consume
  // messages in a live owner prompt; commands cancel it and continue normally.
  bot.on('message',async(ctx,next)=>{
    if(!allowed(ctx)||!pending.has(key(ctx)))return next();
    if(pending.get(key(ctx))<=Date.now()){pending.delete(key(ctx));return next();}
    if(String(ctx.message?.text??'').startsWith('/')){pending.delete(key(ctx));return next();}
    return saveChannel(ctx,readBackupChannelInput(ctx.message));
  });
  bot.on('callback_query',async(ctx,next)=>{if(allowed(ctx))pending.delete(key(ctx));return next();});
  const safeBackupReplyError=error=>{
    const message=String(error?.message??'');
    return /^(Backup destination must be a private channel\.|pg_dump unavailable|pg_dump failed \(exit |Unsupported PostgreSQL backup connection option|Database backup exceeds|Database authentication failed|Database not found|Database connection failed|Database connection limit or quota|Database user lacks permission|Built-in PostgreSQL snapshot failed|Backup channel permission denied|Telegram rejected|Telegram rate limited|Telegram did not |Insufficient disk space|Temporary backup directory|No active database configured\.|Backup failed;)/.test(message)?message:'Backup failed. Check the private channel, PostgreSQL client, disk and quota.';
  };
  const doBackup=guard(async ctx=>{
    await ack(ctx);
    const s=await service.status();
    if(!s.enabled)return ctx.reply('Open /database and choose Set backup channel first.');
    if(s.busy)return ctx.reply('A database operation is already running.');
    await ctx.reply('🔐 Preparing encrypted PostgreSQL backup. The manifest will be posted in your backup channel.');
    void service.backup(ctx.telegram).then(result=>{
      const format=result.mode==='node-pg'?'\nFormat: Built-in Node PostgreSQL snapshot (pg_dump not installed)':'\nFormat: PostgreSQL custom dump (pg_dump)';
      return ctx.reply('✅ Backup completed\nSnapshot: '+result.createdAt+'\nParts: '+result.parts+format+'\nManifest file ID:\n'+result.manifestFileId);
    }).catch(error=>ctx.reply('❌ '+safeBackupReplyError(error))).catch(()=>{});
  });
  bot.command('backup',doBackup);
  bot.action('db:backup',doBackup);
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
