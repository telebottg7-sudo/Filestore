import test from 'node:test';
import assert from 'node:assert/strict';
import { maintenanceDelay, maintenanceTimer, subscribeRuntimeSignal, signalRuntime } from '../src/database/eco.js';
import { createRuntimeStore } from '../src/database/runtime-store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
test('eco maintenance aligns all workers without changing legacy delays', () => {
  const pool = { ecoMode: true, ecoMaintenanceMs: 1_800_000 };
  assert.equal(maintenanceDelay(pool, 60_000, 123_456), 1_676_544);
  assert.equal(maintenanceDelay(pool, 20_000, 1_800_001), 1_799_999);
  assert.equal(maintenanceDelay({}, 20_000, 123), 20_000);
  const stop = maintenanceTimer(pool, () => assert.fail('stopped timer executed'), 60_000);
  stop();
});
test('runtime signal wakes only subscribers and can be removed', () => {
  const values = [];
  const stop = subscribeRuntimeSignal('test', value => values.push(value));
  signalRuntime('other', 1);
  signalRuntime('test', 2);
  stop();
  signalRuntime('test', 3);
  assert.deepEqual(values, [2]);
});
test('local heartbeat state records and removes bot health', () => {
  const dir = mkdtempSync(join(tmpdir(), 'filestore-runtime-'));
  const store = createRuntimeStore(join(dir, 'health.sqlite'));
  try {
    assert.equal(store.summary().storage, 'sqlite');
    store.record(1, 'running', 10);
    store.record(2, 'error', 20);
    assert.deepEqual(store.get(1), {status:'running',now:10});
    assert.equal(store.summary().healthy, 1);
    assert.equal(store.summary().monitored, 2);
    store.remove(1);
    assert.equal(store.summary().healthy, 0);
  } finally { store.close(); rmSync(dir, {recursive:true,force:true}); }
});
