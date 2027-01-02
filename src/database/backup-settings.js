// Persist only the destination ID; never write encryption keys or bot tokens
// to settings. A saved destination overrides the optional environment value.
export function createBackupSettingsStore(pool) {
  return {
    async read() {
      const {rows}=await pool.query("SELECT value FROM app_settings WHERE key = 'database_backup_channel'");
      if(!rows.length)return undefined;
      const chatId=rows[0].value?.chatId;
      if(typeof chatId!=='string'||! /^-100\d+$/.test(chatId))throw new Error('Invalid saved backup channel.');
      return chatId;
    },
    async save(chatId,ownerId) {
      if(typeof chatId!=='string'||! /^-100\d+$/.test(chatId))throw new Error('Invalid backup channel.');
      await pool.query(`INSERT INTO app_settings(key,value,updated_by) VALUES('database_backup_channel',jsonb_build_object('chatId',$1::text),$2)
        ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_by=EXCLUDED.updated_by,updated_at=NOW()`,[chatId,ownerId]);
    },
  };
}

export function readBackupChannelInput(message) {
  const forwarded=message?.forward_origin;
  const chat=forwarded?.type==='channel'?forwarded.chat:message?.forward_from_chat;
  const value=chat?.type==='channel'?String(chat.id):String(message?.text??'').trim();
  return /^-100\d+$/.test(value)?value:null;
}

export async function validateBackupDestination(telegram,chatId,ownerId) {
  if(!/^-100\d+$/.test(String(chatId)))throw new Error('Send a private channel ID beginning with -100, or forward a channel post.');
  try {
    const chat=await telegram.getChat(chatId);
    if(chat.type!=='channel'||chat.username||chat.active_usernames?.length)throw new Error('PRIVATE');
    const me=await telegram.getMe();
    const member=await telegram.getChatMember(chatId,me.id);
    if(member.status!=='creator'&&!(member.status==='administrator'&&member.can_post_messages===true))throw new Error('POST');
    // Validate that the person configuring a destination also manages it.
    if(ownerId!=null){
      const owner=await telegram.getChatMember(chatId,ownerId);
      if(!['creator','administrator'].includes(owner.status))throw new Error('OWNER');
    }
    return {chatId:String(chatId),title:String(chat.title??'Private channel'),canDelete:member.status==='creator'||member.can_delete_messages===true};
  }catch(error){
    if(error.message==='PRIVATE')throw new Error('Choose a private Telegram channel, not a public channel or group.');
    if(error.message==='POST')throw new Error('Add the main bot as channel administrator with permission to post messages.');
    if(error.message==='OWNER')throw new Error('You must be an administrator of the backup channel.');
    throw new Error('Could not access the channel. Check its ID and the main bot’s administrator permissions.');
  }
}
