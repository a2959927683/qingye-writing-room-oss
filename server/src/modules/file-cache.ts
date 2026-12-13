import { promises as fs } from "node:fs";
import path from "node:path";

interface CacheEntry<T> {
  sig: string;
  value: T;
}

export interface FileSignatureCache<T> {
  getOrLoad(filePath: string, loader: () => Promise<T>): Promise<T>;
  set(filePath: string, value: T): Promise<void>;
  invalidate(filePath: string): void;
  invalidatePrefix(dirPrefix: string): void;
  clear(): void;
}

const registeredCaches = new Set<{
  invalidate(filePath: string): void;
  invalidatePrefix(dirPrefix: string): void;
  clear(): void;
}>();

function normalizePathKey(target: string): string {
  return path.resolve(target);
}

export function invalidateFileCachePath(filePath: string): void {
  const normalized = normalizePathKey(filePath);
  for (const cache of registeredCaches) cache.invalidate(normalized);
}

export function invalidateFileCachesInDir(dirPath: string): void {
  const normalized = normalizePathKey(dirPath);
  const withSep = normalized.endsWith(path.sep) ? normalized : `${normalized}${path.sep}`;
  for (const cache of registeredCaches) cache.invalidatePrefix(withSep);
}

export function createFileSignatureCache<T>(options: { maxEntries?: number } = {}): FileSignatureCache<T> {
  const maxEntries = Math.max(16, options.maxEntries ?? 256);
  const entries = new Map<string, CacheEntry<T>>();

  const api: FileSignatureCache<T> = {
    async getOrLoad(filePath: string, loader: () => Promise<T>): Promise<T> {
      const key = normalizePathKey(filePath);
      let sig: string | null = null;
      try {
        const st = await fs.stat(key);
        sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
      } catch {
        entries.delete(key);
        return loader();
      }
      const hit = entries.get(key);
      if (hit && hit.sig === sig) {
        entries.delete(key);
        entries.set(key, hit);
        return hit.value;
      }
      const value = await loader();
      if (entries.size >= maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest !== undefined) entries.delete(oldest);
      }
      entries.set(key, { sig, value });
      return value;
    },

    async set(filePath: string, value: T): Promise<void> {
      const key = normalizePathKey(filePath);
      try {
        const st = await fs.stat(key);
        const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
        if (entries.size >= maxEntries) {
          const oldest = entries.keys().next().value;
          if (oldest !== undefined) entries.delete(oldest);
        }
        entries.delete(key);
        entries.set(key, { sig, value });
      } catch {
        entries.delete(key);
      }
    },

    invalidate(filePath: string): void {
      entries.delete(normalizePathKey(filePath));
    },

    invalidatePrefix(prefixWithSep: string): void {
      const exactNoSep = prefixWithSep.endsWith(path.sep) ? prefixWithSep.slice(0, -1) : prefixWithSep;
      for (const k of entries.keys()) {
        if (k === exactNoSep || k.startsWith(prefixWithSep)) entries.delete(k);
      }
    },

    clear(): void {
      entries.clear();
    },
  };

  registeredCaches.add(api);
  return api;
}
