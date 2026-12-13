import { parseApiErrorBody } from "../../shared/errors";

let cachedDeviceId: string | null = null;

export function newRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) =>
    value.toString(16).padStart(2, "0")).join("");
}

export function getDeviceId(): string {
  if (cachedDeviceId) return cachedDeviceId;
  const key = "qingye-device-id";
  try {
    const existing = localStorage.getItem(key);
    if (existing && /^[a-z0-9_-]{8,80}$/i.test(existing)) return (cachedDeviceId = existing);
    const generated = newRequestId();
    localStorage.setItem(key, generated);
    return (cachedDeviceId = generated);
  } catch {
    return (cachedDeviceId = newRequestId());
  }
}

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: Record<string, unknown>;
  readonly errorId: string | undefined;

  constructor(message: string, code = "unknown", status = 0, details: Record<string, unknown> = {}, errorId?: string) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.details = details;
    this.errorId = errorId;
  }
}

const unauthorizedListeners = new Set<() => void>();

export function subscribeUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function notifyUnauthorized(): void {
  for (const listener of unauthorizedListeners) listener();
}

let sessionRevision = 0;

export function apiSessionRevision(): number {
  return sessionRevision;
}

export function resetApiSession(): void {
  sessionRevision += 1;
  invalidateApiCache();
}

const GET_CACHE_TTL_MS = 1_500;
const GET_CACHE_MAX = 64;
const getResponseCache = new Map<string, { expiresAt: number; data: unknown }>();
const inFlightGets = new Map<string, Promise<unknown>>();

function cacheKeyOf(path: string): string {
  return `${getDeviceId()}::${path}`;
}

export function invalidateApiCache(prefix?: string): void {
  for (const cache of [getResponseCache, inFlightGets]) {
    for (const key of cache.keys()) {
      if (!prefix || key.includes(`::${prefix}`)) cache.delete(key);
    }
  }
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const revision = sessionRevision;
  const method = (init.method ?? "GET").toUpperCase();
  const useGetCache =
    method === "GET" &&
    (!init.cache || init.cache === "default") &&
    init.body === undefined && !init.signal && !init.headers;
  const cacheKey = useGetCache ? cacheKeyOf(path) : "";

  if (useGetCache) {
    const cached = getResponseCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      getResponseCache.delete(cacheKey);
      getResponseCache.set(cacheKey, cached);
      return structuredClone(cached.data) as T;
    }
    if (cached) getResponseCache.delete(cacheKey);

    const pending = inFlightGets.get(cacheKey);
    if (pending) return structuredClone(await pending) as T;
  } else if (method !== "GET" && method !== "HEAD") {
    invalidateApiCache();
  }

  const execute = async (): Promise<T> => {
    const headers = new Headers(init.headers);
    if (!headers.has("X-Device-Id")) headers.set("X-Device-Id", getDeviceId());

    if (typeof init.body === "string" && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    let response: Response;
    try {
      response = await fetch(path, { ...init, headers });
    } catch (error) {
      if (init.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
      throw new ApiError("连不上服务器，请检查网络或稍后重试", "network", 0);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      if (init.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
      throw new ApiError("连接中断，没收到服务器的完整回复", "network", response.status);
    }
    if (revision !== sessionRevision) {
      throw new ApiError("账号已切换，请重新打开页面", "session_changed");
    }
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        if (response.ok) throw new ApiError("服务器的回复读不了，请稍后再试", "invalid_response", response.status);
      }
    }
    if (!response.ok) {
      if (response.status === 401 && !path.startsWith("/api/auth/")) {
        notifyUnauthorized();
      }
      const parsed = parseApiErrorBody(body, response.status);
      throw new ApiError(parsed.message, parsed.code, response.status, parsed.details, parsed.errorId);
    }
    if (method !== "GET" && method !== "HEAD") {
      invalidateApiCache();
    }
    return body as T;
  };

  if (useGetCache) {
    const promise: Promise<T> = execute().then((value) => {

      if (inFlightGets.get(cacheKey) === promise) {
        if (getResponseCache.size >= GET_CACHE_MAX) {
          const oldest = getResponseCache.keys().next().value;
          if (oldest !== undefined) getResponseCache.delete(oldest);
        }
        getResponseCache.set(cacheKey, { expiresAt: Date.now() + GET_CACHE_TTL_MS, data: value });
      }
      return value;
    }).finally(() => {
      if (inFlightGets.get(cacheKey) === promise) inFlightGets.delete(cacheKey);
    });
    inFlightGets.set(cacheKey, promise);
    return structuredClone(await promise) as T;
  }
  return execute();
}

export function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

export function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.trim() ? error.message : fallback;
}
