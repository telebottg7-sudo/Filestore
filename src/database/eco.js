// Coalesce idle maintenance into the same wall-clock window so Neon can suspend.
const listeners = new Map();
export function ecoEnabled(pool) { return pool?.ecoMode === true; }
export function maintenanceDelay(pool, legacy, now = Date.now()) {
  if (!ecoEnabled(pool)) return legacy;
  const interval = pool.ecoMaintenanceMs || 30 * 60_000;
  return interval - (now % interval);
}
export function maintenanceTimer(pool, callback, legacy) {
  if (!ecoEnabled(pool)) {
    const timer = setInterval(callback, legacy);
    timer.unref?.();
    return () => clearInterval(timer);
  }
  let stopped = false, timer;
  function schedule() {
    if (stopped) return;
    timer = setTimeout(() => { schedule(); callback(); }, maintenanceDelay(pool, legacy));
    timer.unref?.();
  }
  schedule();
  return () => { stopped = true; clearTimeout(timer); };
}
export function subscribeRuntimeSignal(topic, listener) {
  const group = listeners.get(topic) ?? new Set();
  listeners.set(topic, group);
  group.add(listener);
  return () => { group.delete(listener); if (!group.size) listeners.delete(topic); };
}
export function signalRuntime(topic, value) {
  for (const listener of listeners.get(topic) ?? []) {
    try { listener(value); } catch {}
  }
}
