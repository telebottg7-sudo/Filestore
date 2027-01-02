// Legacy names take precedence to avoid changing the identity of an existing deployment.
const envValue = (source, legacy, simple) => String(source[legacy] ?? '').trim() || String(source[simple] ?? '').trim();
export const getMainBotToken = (source = process.env) => envValue(source, 'MAIN_BOT_TOKEN', 'BOT_TOKEN');
export const getOwnerIds = (source = process.env) => envValue(source, 'ADMIN_IDS', 'OWNER_ID');
export function getHttpPort(source = process.env) {
  for (const value of [source.FILESTORE_PORT, source.PORT, 3000]) {
    const port = Number(value);
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  }
  return 3000;
}
