import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const require = createRequire(import.meta.url);
// Only disposable runtime health is stored here. PostgreSQL is the authority
// for every user, file, queue, payment, permission and wallet record.
export function createRuntimeStore(path, logger = console) {
  let db, statement, reader;
  let mode = 'memory';
  const memory = new Map();
  if (path) {
    try {
      const { DatabaseSync } = require('node:sqlite');
      if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
      db = new DatabaseSync(path);
      db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; CREATE TABLE IF NOT EXISTS runtime_health (bot_id TEXT PRIMARY KEY, status TEXT NOT NULL, checked_at INTEGER NOT NULL); DELETE FROM runtime_health;");
      statement = db.prepare('INSERT INTO runtime_health(bot_id,status,checked_at) VALUES(?,?,?) ON CONFLICT(bot_id) DO UPDATE SET status=excluded.status,checked_at=excluded.checked_at');
      reader = db.prepare('SELECT status, checked_at AS now FROM runtime_health WHERE bot_id=?');
      mode = 'sqlite';
    } catch {
      try { db?.close(); } catch {}
      db = undefined;
      logger.warn?.('Local SQLite unavailable; using in-memory runtime health');
    }
  }
  return {
    record(id, status, now = Date.now()) {
      memory.set(String(id), {status, now});
      if (db) {
        try { statement.run(String(id), status, now); }
        catch { try { db.close(); } catch {} db = undefined; mode = 'memory'; }
      }
    },
    remove(id) {
      memory.delete(String(id));
      try { db?.prepare('DELETE FROM runtime_health WHERE bot_id=?').run(String(id)); } catch {}
    },
    get(id) {
      if (db) { try { const row = reader.get(String(id)); return row ? {status:row.status,now:row.now} : undefined; } catch {} }
      return memory.get(String(id));
    },
    summary() { return { storage: mode, monitored: memory.size, healthy: [...memory.values()].filter(x=>x.status === 'running').length }; },
    close() { try { db?.close(); } catch {} db = undefined; memory.clear(); },
  };
}
