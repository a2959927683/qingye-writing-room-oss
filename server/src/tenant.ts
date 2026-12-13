import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR } from "./config.js";

export const ROOT_TENANT = "root";
const USER_TENANT_RE = /^usr_[a-z0-9]{8,32}$/;

const tenantStorage = new AsyncLocalStorage<string>();
const activeTenantRefs = new Map<string, number>();
const tenantIdleHooks = new Set<(tenantId: string) => void>();

export function registerTenantIdleHook(hook: (tenantId: string) => void): () => void {
  tenantIdleHooks.add(hook);
  return () => tenantIdleHooks.delete(hook);
}

export function isTenantActive(tenantId: string): boolean {
  return (activeTenantRefs.get(tenantId) ?? 0) > 0;
}

export function assertTenantId(tenantId: string): string {
  if (tenantId === ROOT_TENANT || USER_TENANT_RE.test(tenantId)) {
    return tenantId;
  }
  throw new Error(`非法的租户标识：${tenantId}`);
}

export function currentTenantId(): string {
  return tenantStorage.getStore() ?? ROOT_TENANT;
}

export function runWithTenant<T>(tenantId: string, fn: () => T): T {
  const safe = assertTenantId(tenantId);
  activeTenantRefs.set(safe, (activeTenantRefs.get(safe) ?? 0) + 1);
  const release = () => {
    const next = (activeTenantRefs.get(safe) ?? 1) - 1;
    if (next <= 0) {
      activeTenantRefs.delete(safe);
      for (const hook of tenantIdleHooks) hook(safe);
    } else {
      activeTenantRefs.set(safe, next);
    }
  };
  let result: T;
  try {
    result = tenantStorage.run(safe, fn);
  } catch (error) {
    release();
    throw error;
  }
  if (result && typeof (result as unknown as PromiseLike<unknown>).then === "function") {
    return (result as unknown as Promise<unknown>).finally(release) as T;
  }
  release();
  return result;
}

export function tenantScopeKey(key: string, tenantId = currentTenantId()): string {
  return `${tenantId}::${key}`;
}

export function tenantDataDir(tenantId = currentTenantId()): string {
  const safe = assertTenantId(tenantId);
  if (safe === ROOT_TENANT) return DATA_DIR;
  return path.join(DATA_DIR, "users", safe);
}

export function tenantBooksDir(tenantId = currentTenantId()): string {
  return path.join(tenantDataDir(tenantId), "books");
}

export function tenantDeconstructWorksDir(tenantId = currentTenantId()): string {
  return path.join(tenantDataDir(tenantId), "deconstruct", "works");
}

export function tenantTrashBooksDir(tenantId = currentTenantId()): string {
  return path.join(tenantDataDir(tenantId), "trash", "books");
}

export function tenantTrashDeconstructDir(tenantId = currentTenantId()): string {
  return path.join(tenantDataDir(tenantId), "trash", "deconstruct");
}

export function tenantDbFile(tenantId = currentTenantId()): string {
  return path.join(tenantDataDir(tenantId), "app.db");
}

export function listKnownTenantIds(): string[] {
  const ids = [ROOT_TENANT];
  const usersDir = path.join(DATA_DIR, "users");
  try {
    for (const entry of fs.readdirSync(usersDir, { withFileTypes: true })) {
      if (entry.isDirectory() && USER_TENANT_RE.test(entry.name)) {
        ids.push(entry.name);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.error("[tenant] 扫描用户数据目录失败", error);
    }
  }
  return ids;
}
