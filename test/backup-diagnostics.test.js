import test from 'node:test';
import assert from 'node:assert/strict';
import { pgFailure,backupStageFailure,BackupFailure } from '../src/database/backup-errors.js';
import { directBackupUrl,loadBackupConfig } from '../src/database/backup-config.js';
test('Postgres failures classify safely without exposing stderr',()=>{
  const secret='postgresql://user:secret@example/db';
  for(const [reason,stderr,expected] of [
    ['missing','','CLIENT_MISSING'],
    ['timeout','','CLIENT_TIMEOUT'],
    ['exit','aborting because of server version mismatch '+secret,'CLIENT_VERSION'],
    ['exit','compute quota exceeded '+secret,'DATABASE_QUOTA'],
    ['exit','password authentication failed '+secret,'DATABASE_AUTH'],
    ['exit','disk quota exceeded '+secret,'DISK_FULL'],
    ['exit','connection refused '+secret,'DATABASE_CONNECT'],
    ['exit','unrecognized error '+secret,'CLIENT_FAILED'],
  ]){
    const error=pgFailure('pg_dump',stderr,reason);
    assert.equal(error.code,expected);assert.doesNotMatch(error.message,/secret|postgresql:\/\//);
  }
});
test('stage errors retain safe codes and redact arbitrary raw failures',()=>{
  const e=pgFailure('pg_dump','','missing');
  assert.equal(backupStageFailure('dump',e),e);
  assert.equal(backupStageFailure('archive',{code:'ENOSPC'}).code,'DISK_FULL');
  assert.equal(backupStageFailure('upload',{response:{error_code:429,description:'secret'}}).code,'TELEGRAM_RATE_LIMIT');
  assert.equal(backupStageFailure('channel',{response:{error_code:403}}).code,'TELEGRAM_ACCESS');
  assert.doesNotMatch(backupStageFailure('encrypt',Error('secret')).message,/secret/);
});
test('Neon pooler URLs resolve to direct endpoints for backup only',()=>{
  const url='postgresql://u:p@ep-example-pooler.us-east-2.aws.neon.tech/neondb?sslmode=require&channel_binding=require';
  const direct=url.replace('-pooler','');
  assert.equal(directBackupUrl(url),direct);
  const cfg=loadBackupConfig({DATABASE_URL:url});
  assert.equal(cfg.databaseUrl,url);assert.equal(cfg.backupUrl,direct);
  const other='postgresql://u:p@aws-0-us-east-1.pooler.supabase.com:5432/postgres';
  assert.equal(directBackupUrl(other),other);
  assert.equal(loadBackupConfig({DATABASE_URL:url,DATABASE_BACKUP_URL:direct}).backupUrl,direct);
});
