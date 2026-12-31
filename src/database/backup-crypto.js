import { createCipheriv, createDecipheriv, createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, stat, appendFile } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

const MAGIC = Buffer.from('FSBK0001');
const HEADER_SIZE = MAGIC.length + 12;
const TAG_SIZE = 16;
export const CHUNK_SIZE = 16 * 1024 * 1024;
export const MAX_BACKUP_BYTES = 1024 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 256 * 1024;

export async function encryptArchive(input, output, key) {
  const iv = randomBytes(12);
  const header = Buffer.concat([MAGIC, iv]);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(header);
  await appendFile(output, header, { flag: 'wx', mode: 0o600 });
  await pipeline(createReadStream(input), cipher, createWriteStream(output, { flags: 'a', mode: 0o600 }));
  await appendFile(output, cipher.getAuthTag());
}

export async function decryptArchive(input, output, key) {
  const size = (await stat(input)).size;
  if (size <= HEADER_SIZE + TAG_SIZE || size > MAX_BACKUP_BYTES) throw new Error('Invalid encrypted backup size.');
  const handle = await open(input, 'r');
  const header = Buffer.alloc(HEADER_SIZE), tag = Buffer.alloc(TAG_SIZE);
  try {
    await handle.read(header, 0, HEADER_SIZE, 0);
    await handle.read(tag, 0, TAG_SIZE, size - TAG_SIZE);
  } finally { await handle.close(); }
  if (!header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Unrecognized encrypted backup format.');
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(MAGIC.length));
  decipher.setAAD(header);
  decipher.setAuthTag(tag);
  try {
    await pipeline(createReadStream(input, { start: HEADER_SIZE, end: size - TAG_SIZE - 1 }), decipher,
      createWriteStream(output, { flags: 'wx', mode: 0o600 }));
  } catch { throw new Error('Backup authentication failed; restore refused.'); }
}

// Manifest signs the exact ordered metadata, including Telegram file IDs and chunk hashes.
function normalizedManifest(m) {
  return {version:m.version, backupId:m.backupId, createdAt:m.createdAt, source:m.source,
    totalBytes:m.totalBytes, parts:m.parts.map(p=>({fileId:p.fileId, size:p.size, sha256:p.sha256}))};
}
function mac(m, key) {
  return createHmac('sha256', key).update('filestore-backup-manifest-v1\0').update(JSON.stringify(normalizedManifest(m))).digest();
}
export function signManifest(m,key) { return {...normalizedManifest(m), signature:mac(m,key).toString('hex')}; }
export function validateManifest(m,key) {
  if (!m || m.version !== 1 || !/^[a-f0-9-]{36}$/i.test(m.backupId ?? '') ||
      !Number.isFinite(Date.parse(m.createdAt)) || !['primary','standby'].includes(m.source) ||
      !Number.isSafeInteger(m.totalBytes) || m.totalBytes <= 36 || m.totalBytes > MAX_BACKUP_BYTES ||
      !Array.isArray(m.parts) || m.parts.length < 1 || m.parts.length > Math.ceil(MAX_BACKUP_BYTES/CHUNK_SIZE) ||
      !/^[a-f0-9]{64}$/i.test(m.signature ?? '')) throw new Error('Invalid backup manifest.');
  let total = 0;
  for (const [i,p] of m.parts.entries()) {
    if (!p || typeof p.fileId !== 'string' || !/^[A-Za-z0-9_-]{1,1024}$/.test(p.fileId) ||
        !Number.isSafeInteger(p.size) || p.size < 1 || p.size > CHUNK_SIZE ||
        (i < m.parts.length-1 && p.size !== CHUNK_SIZE) || !/^[a-f0-9]{64}$/i.test(p.sha256 ?? '')) {
      throw new Error('Invalid backup chunk metadata.');
    }
    total += p.size;
  }
  if (total !== m.totalBytes || !timingSafeEqual(mac(m,key), Buffer.from(m.signature,'hex'))) throw new Error('Backup manifest authentication failed.');
  return normalizedManifest(m);
}
export function sha256(buffer) { return createHash('sha256').update(buffer).digest('hex'); }
