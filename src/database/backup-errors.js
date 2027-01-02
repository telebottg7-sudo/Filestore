// Only fixed diagnostic messages leave this module. Never expose raw child
// stderr, Telegram errors, connection URLs, bot tokens or SQL values.
export class BackupFailure extends Error {
  constructor(code,message){super(message);this.name='BackupFailure';this.code=code;}
}
export function pgFailure(program,stderr='',reason='exit') {
  const tool=program==='pg_restore'?'pg_restore':'pg_dump';
  const fail=(code,message)=>new BackupFailure(code,tool+': '+message);
  if(reason==='missing')return fail('CLIENT_MISSING','PostgreSQL client is missing. Deploy using the repository Dockerfile.');
  if(reason==='timeout')return fail('CLIENT_TIMEOUT','Operation timed out. Check database connectivity and database size.');
  const s=String(stderr).toLowerCase();
  if(/server version mismatch|server version:.*pg_dump version|aborting because of server version/.test(s))return fail('CLIENT_VERSION','Client is older than the database server. Deploy the updated Dockerfile or install a compatible PostgreSQL client.');
  if(/no space left on device|disk quota exceeded/.test(s))return fail('DISK_FULL','Server temporary disk space is insufficient.');
  if(/quota|compute time limit|compute limit|exceeded.*limit|compute.*exhausted|resource.*exhausted/.test(s))return fail('DATABASE_QUOTA','Database quota or resource limit reached. A new snapshot cannot be created until access returns.');
  if(/password authentication failed|authentication failed|no pg_hba.conf entry|role .* does not exist/.test(s))return fail('DATABASE_AUTH','Database authentication failed. Verify the configured database URL.');
  if(/permission denied|must be owner|insufficient privilege/.test(s))return fail('DATABASE_PERMISSION','The database user lacks permissions required for this operation.');
  if(/certificate|ssl error|ssl connection|channel binding|invalid connection option/.test(s))return fail('DATABASE_TLS','Database TLS or connection options are incompatible. Use a supported direct or session connection URL.');
  if(/could not translate host|could not connect|connection refused|connection timed out|network is unreachable|server closed the connection|connection.*failed|connection reset/.test(s))return fail('DATABASE_CONNECT','Could not connect to PostgreSQL. Check database status, quota, and network access.');
  return fail('CLIENT_FAILED','PostgreSQL operation failed. Verify the database URL, service availability, database permissions and client version.');
}
export function backupStageFailure(stage,error) {
  if(error instanceof BackupFailure)return error;
  if(error?.code==='ENOSPC'||error?.code==='EDQUOT')return new BackupFailure('DISK_FULL','Temporary server disk space is insufficient.');
  if(stage==='channel'||stage==='upload'||stage==='manifest'){
    const status=Number(error?.response?.error_code??error?.statusCode??error?.code);
    if(status===429)return new BackupFailure('TELEGRAM_RATE_LIMIT','Telegram is rate limiting backup uploads. Retry later.');
    if(status===403||status===400)return new BackupFailure('TELEGRAM_ACCESS','Telegram rejected the channel or upload. Check that the bot is an administrator with posting permission.');
    return new BackupFailure('TELEGRAM_FAILED','Telegram '+(stage==='channel'?'channel validation':'backup upload')+' failed. Check channel access and network.');
  }
  if(stage==='dump')return new BackupFailure('DUMP_FAILED','PostgreSQL dump failed. Check client availability, database access and quota.');
  if(stage==='encrypt')return new BackupFailure('ENCRYPT_FAILED','Backup encryption or archive creation failed. Check server disk and encryption configuration.');
  return new BackupFailure('ARCHIVE_FAILED','Backup archive could not be prepared. Check temporary disk and server permissions.');
}
