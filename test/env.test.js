import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, loadRuntimeConfig } from '../src/config/env.js';
const valid = {
  NODE_ENV: 'test', LOG_LEVEL: 'silent', MAIN_BOT_TOKEN: '123:TEST_TOKEN',
  DATABASE_URL: 'postgres://test:test@localhost:5432/filestore', TOKEN_ENCRYPTION_KEY: '', ADMIN_IDS: '12345,67890,12345',
};
test('loads config and deduplicates admin IDs', () => {
  const config = loadConfig(valid);
  assert.equal(config.nodeEnv, 'test');
  assert.deepEqual(config.adminIds, [12345, 67890]);
});
test('rejects missing required values', () => {
  assert.throws(() => loadConfig({ ...valid, MAIN_BOT_TOKEN: '' }), /Invalid FileStore configuration/);
});
test('rejects malformed admin IDs', () => {
  assert.throws(() => loadConfig({ ...valid, ADMIN_IDS: '123,abc' }), /numeric Telegram user IDs/);
});

test('requires at least one administrator', () => {
  assert.throws(() => loadConfig({ ...valid, ADMIN_IDS: '' }), /at least one Telegram administrator ID/);
});
test('strips accidental surrounding quotes and whitespace from tokens', () => {
  const config = loadConfig({ ...valid, MAIN_BOT_TOKEN: ' "123:TEST_TOKEN" ', DELIVERY_BOT_TOKEN: " '456:DELIVERY' " });
  assert.equal(config.mainBotToken, '123:TEST_TOKEN');
  assert.equal(config.deliveryBotToken, '456:DELIVERY');
});

test('four-field deployment works with the simplified environment names', () => {
  const source={BOT_TOKEN:'123:TEST_TOKEN',OWNER_ID:'12345',DATABASE_URL:'postgresql://user:pass@primary.test/db',BACKUP_DATABASE_URL:'postgresql://user:pass@backup.test/db'};
  const config=loadRuntimeConfig(source);
  assert.equal(config.previewMode,false);
  assert.equal(config.mainBotToken,source.BOT_TOKEN);
  assert.deepEqual(config.adminIds,[1572773888,12345]);
  assert.equal(config.databaseUrl,source.DATABASE_URL);
  assert.equal(config.ecoMode,true);
  assert.equal(loadConfig({...source,DATABASE_ACTIVE:'standby'}).databaseUrl,source.BACKUP_DATABASE_URL);
  assert.equal(loadRuntimeConfig({...source,PORT:'8080'}).port,8080);
  assert.equal(loadRuntimeConfig({...source,PORT:'8080',FILESTORE_PORT:'9000'}).port,9000);
});
