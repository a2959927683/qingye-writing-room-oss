import { AsyncLocalStorage } from "node:async_hooks";

const requestStore = new AsyncLocalStorage<Map<string, unknown>>();

export function runWithRequestCache<T>(fn: () => T): T {
  return requestStore.run(new Map<string, unknown>(), fn);
}

export function getOrComputeRequestCache<T>(key: string, compute: () => T): T {
  const store = requestStore.getStore();
  if (!store) return compute();
  if (store.has(key)) return store.get(key) as T;
  const value = compute();
  store.set(key, value);
  return value;
}

export function invalidateRequestCache(prefix?: string): void {
  const store = requestStore.getStore();
  if (!store) return;
  if (!prefix) {
    store.clear();
    return;
  }
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}
