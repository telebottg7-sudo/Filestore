import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROOT_OWNER_ID,
  mergeOwnerIds,
  listPlatformOwners,
  addPlatformOwner,
  updatePlatformOwnerLabel,
  removePlatformOwner,
  loadPlatformOwnersIntoLiveList,
} from '../src/access/owner-repository.js';
import { loadRuntimeConfig } from '../src/config/env.js';
import { handleOwnerSettingsRoutes } from '../src/web/routes/owner-settings-routes.js';

function createMockOwnerPool(initial = []) {
  const owners = new Map(initial.map((r) => [Number(r.telegram_id), { ...r }]));
  return {
    isMock: false,
    async query(sql, params = []) {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (s.includes('FROM platform_owners po')) {
        return {
          rows: [...owners.values()].map((r) => ({
            telegram_id: String(r.telegram_id),
            label: r.label ?? null,
            added_by: r.added_by ? String(r.added_by) : null,
            created_at: r.created_at ?? new Date().toISOString(),
            username: null,
            first_name: null,
          })),
        };
      }
      if (s.startsWith('SELECT telegram_id FROM platform_owners')) {
        return { rows: [...owners.values()].map((r) => ({ telegram_id: String(r.telegram_id) })) };
      }
      if (s.includes('FROM users WHERE telegram_id = ANY')) {
        return { rows: [] };
      }
      if (s.startsWith('INSERT INTO platform_owners')) {
        const [id, label, addedBy] = params;
        const prev = owners.get(Number(id));
        owners.set(Number(id), {
          telegram_id: Number(id),
          label: label ?? prev?.label ?? null,
          added_by: prev?.added_by ?? addedBy ?? null,
          created_at: prev?.created_at ?? new Date().toISOString(),
        });
        return { rowCount: 1, rows: [] };
      }
      if (s.startsWith('UPDATE platform_owners SET label')) {
        const [id, label] = params;
        if (!owners.has(Number(id))) return { rowCount: 0, rows: [] };
        owners.get(Number(id)).label = label;
        return { rowCount: 1, rows: [] };
      }
      if (s.startsWith('DELETE FROM platform_owners')) {
        const [id] = params;
        const existed = owners.delete(Number(id));
        return { rowCount: existed ? 1 : 0, rows: [] };
      }
      return { rowCount: 0, rows: [] };
    },
  };
}

test('ROOT_OWNER_ID is 1572773888 and loadRuntimeConfig always includes it', () => {
  assert.equal(ROOT_OWNER_ID, 1572773888);

  const cfgEmpty = loadRuntimeConfig({
    MAIN_BOT_TOKEN: '123456:TEST_TOKEN',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/test',
    ADMIN_IDS: '',
  });
  assert.equal(cfgEmpty.previewMode, false);
  assert.deepEqual(cfgEmpty.rootOwnerIds, [1572773888]);
  assert.deepEqual(cfgEmpty.adminIds, [1572773888]);

  const cfgExtra = loadRuntimeConfig({
    MAIN_BOT_TOKEN: '123456:TEST_TOKEN',
    DATABASE_URL: 'postgres://user:pass@localhost:5432/test',
    ADMIN_IDS: '999000111',
  });
  assert.deepEqual(cfgExtra.rootOwnerIds, [1572773888, 999000111]);
  assert.deepEqual(cfgExtra.adminIds, [1572773888, 999000111]);
  assert.deepEqual(mergeOwnerIds([999000111], [1572773888, 222333444]), [1572773888, 999000111, 222333444]);
});

test('add, relabel, load, and remove co-owners syncs live adminIds and protects root/env/self', async () => {
  const pool = createMockOwnerPool();
  const rootOwnerIds = [ROOT_OWNER_ID, 999000111];
  const liveAdminIds = [...rootOwnerIds];

  // Add co-owner
  const added = await addPlatformOwner(pool, {
    telegramId: '222333444',
    label: 'Partner',
    addedBy: ROOT_OWNER_ID,
    rootOwnerIds,
    liveAdminIds,
  });
  assert.equal(added.owner.telegramId, '222333444');
  assert.equal(added.owner.label, 'Partner');
  assert.equal(added.owner.protected, false);
  assert.ok(liveAdminIds.includes(222333444));

  // Invalid ID rejected
  await assert.rejects(
    addPlatformOwner(pool, { telegramId: 'abc', rootOwnerIds, liveAdminIds }),
    /positive numeric/,
  );

  // Relabel co-owner
  const updated = await updatePlatformOwnerLabel(pool, '222333444', 'Co-Admin', rootOwnerIds);
  assert.equal(updated.label, 'Co-Admin');

  // Cannot remove root owner
  await assert.rejects(
    removePlatformOwner(pool, ROOT_OWNER_ID, { actorId: 222333444, rootOwnerIds, liveAdminIds }),
    /root owner cannot be removed/,
  );

  // Cannot remove env owner
  await assert.rejects(
    removePlatformOwner(pool, 999000111, { actorId: ROOT_OWNER_ID, rootOwnerIds, liveAdminIds }),
    /environment variables/,
  );

  // Cannot remove self
  await assert.rejects(
    removePlatformOwner(pool, 222333444, { actorId: 222333444, rootOwnerIds, liveAdminIds }),
    /your own owner access/,
  );

  // Root owner removes co-owner -> removed from liveAdminIds immediately
  const remaining = await removePlatformOwner(pool, 222333444, {
    actorId: ROOT_OWNER_ID,
    rootOwnerIds,
    liveAdminIds,
  });
  assert.equal(remaining.length, 2);
  assert.equal(liveAdminIds.includes(222333444), false);

  // Startup load restores DB owners
  await pool.query('INSERT INTO platform_owners (telegram_id, label, added_by) VALUES ($1, $2, $3)', [555666777, 'Restored', ROOT_OWNER_ID]);
  await loadPlatformOwnersIntoLiveList(pool, rootOwnerIds, liveAdminIds);
  assert.ok(liveAdminIds.includes(555666777));
});

test('owner-settings-routes handles GET/POST/PATCH/DELETE /api/panel/owner/owners', async () => {
  const pool = createMockOwnerPool();
  const config = { rootOwnerIds: [ROOT_OWNER_ID], adminIds: [ROOT_OWNER_ID] };
  let sent = null;
  const sendJson = (_res, code, data) => { sent = { code, data }; };

  const invoke = (method, pathname, body = {}) => handleOwnerSettingsRoutes({
    req: {},
    res: {},
    method,
    pathname,
    auth: { userId: ROOT_OWNER_ID, isOwner: true },
    pool,
    config,
    sendJson,
    readJsonBody: async () => body,
    ROOT_OWNER_ID,
    listPlatformOwners,
    addPlatformOwner,
    updatePlatformOwnerLabel,
    removePlatformOwner,
  });

  await invoke('POST', '/api/panel/owner/owners', { telegramId: '777888999', label: 'Mod' });
  assert.equal(sent.code, 201);
  assert.ok(config.adminIds.includes(777888999));

  await invoke('GET', '/api/panel/owner/owners');
  assert.equal(sent.code, 200);
  assert.equal(sent.data.owners.length, 2);
  assert.equal(sent.data.rootOwnerId, '1572773888');

  await invoke('PATCH', '/api/panel/owner/owners/777888999', { label: 'Lead Mod' });
  assert.equal(sent.code, 200);
  assert.equal(sent.data.owner.label, 'Lead Mod');

  await invoke('DELETE', '/api/panel/owner/owners/777888999');
  assert.equal(sent.code, 200);
  assert.equal(config.adminIds.includes(777888999), false);
});
