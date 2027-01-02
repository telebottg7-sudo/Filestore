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

export function getPublicAppUrl(source = process.env) {
  const candidates = [
    { value: source.APP_URL, allowBareHost: false },
    { value: source.WEB_PANEL_URL, allowBareHost: false },
    { value: source.PUBLIC_URL, allowBareHost: false },
    { value: source.RENDER_EXTERNAL_URL, allowBareHost: false },
    { value: source.RENDER_EXTERNAL_HOSTNAME, allowBareHost: true },
    { value: source.RAILWAY_PUBLIC_DOMAIN, allowBareHost: true },
    { value: source.KOYEB_PUBLIC_DOMAIN, allowBareHost: true },
  ];
  for (const { value, allowBareHost } of candidates) {
    let raw = String(value ?? '').trim();
    if (!raw) continue;
    if (allowBareHost && !raw.includes('://')) {
      raw = `https://${raw}`;
    }
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.toString().replace(/\/$/, '');
      }
    } catch {}
  }
  return '';
}

