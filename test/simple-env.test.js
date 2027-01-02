import test from 'node:test';
import assert from 'node:assert/strict';
import {getMainBotToken,getOwnerIds,getHttpPort} from '../src/config/env-names.js';
import {selectDatabase,loadBackupConfig} from '../src/database/backup-config.js';
const primary='postgresql://user:pass@primary.example/db';
const standby='postgresql://user:pass@standby.example/db';
test('simplified aliases and legacy precedence',()=>{
  assert.equal(getMainBotToken({BOT_TOKEN:'token'}),'token');
  assert.equal(getMainBotToken({BOT_TOKEN:'new',MAIN_BOT_TOKEN:'old'}),'old');
  assert.equal(getOwnerIds({OWNER_ID:'42'}),'42');
  assert.equal(getOwnerIds({OWNER_ID:'42',ADMIN_IDS:'1,2'}),'1,2');
  assert.equal(getOwnerIds({OWNER_ID:'42',ADMIN_IDS:' '}),'42');
});
test('standby alias preserves explicit selection and does not enable encrypted Telegram backups',()=>{
  const source={DATABASE_URL:primary,BACKUP_DATABASE_URL:standby};
  assert.equal(selectDatabase(source).databaseUrl,primary);
  assert.equal(selectDatabase({...source,DATABASE_ACTIVE:'standby'}).databaseUrl,standby);
  assert.equal(loadBackupConfig(source).restoreUrl,standby);
  assert.equal(loadBackupConfig(source).enabled,false);
  assert.throws(()=>selectDatabase({...source,BACKUP_DATABASE_URL:primary}),/different/);
  assert.equal(selectDatabase({...source,STANDBY_DATABASE_URL:'postgresql://user:pass@legacy.example/db'}).standbyUrl,'postgresql://user:pass@legacy.example/db');
});
test('host port is optional and explicit port wins',()=>{
  assert.equal(getHttpPort({}),3000);
  assert.equal(getHttpPort({PORT:'8080'}),8080);
  assert.equal(getHttpPort({FILESTORE_PORT:'9000',PORT:'8080'}),9000);
  assert.equal(getHttpPort({FILESTORE_PORT:'bad',PORT:'8080'}),8080);
});
