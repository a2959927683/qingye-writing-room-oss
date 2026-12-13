import { DECONSTRUCT_CHANNEL, type BookEvent, type BookEventKind, type BookEventScope } from "../../../shared/types.js";
import { currentTenantId, runWithTenant } from "../tenant.js";
import { invalidateRequestCache } from "../request-cache.js";

export { DECONSTRUCT_CHANNEL };
export type EventKind = BookEventKind;
export type EventScope = BookEventScope;
export type AppEvent = BookEvent;

export interface EventSubscription {
  lineId: string;
  deviceId?: string;
}

type LineEventKind = Exclude<EventKind, "line" | "trash" | "presence" | "deconstruct" | "series">;
type BookScopedEventKind = "line" | "trash" | "series";
type GlobalScopedEventKind = "deconstruct";
type LineScope = Extract<EventScope, { type: "line" }>;
type BookScope = Extract<EventScope, { type: "book" }>;
type DeviceScope = Extract<EventScope, { type: "device" }>;
type GlobalScope = Extract<EventScope, { type: "global" }>;
type Listener = (event: AppEvent) => void;

interface StoredEvent {
  tenantId: string;
  atMs: number;
  event: AppEvent;
}

const MIN_RETAINED_EVENTS = 1000;
const MIN_RETENTION_MS = 10 * 60 * 1000;
const MAIN_LINE = "main";

let seq = 0;
const events: StoredEvent[] = [];
const listeners = new Set<{
  tenantId: string;
  bookId: string;
  listener: Listener;
  subscription?: EventSubscription;
}>();

function isVisible(
  record: StoredEvent,
  tenantId: string,
  bookId: string,
  subscription?: EventSubscription,
): boolean {
  if (record.tenantId !== tenantId) return false;
  const { event } = record;
  if (event.scope.type === "global") {
    return bookId === DECONSTRUCT_CHANNEL && event.bookId === DECONSTRUCT_CHANNEL;
  }
  if (event.bookId !== bookId) return false;
  if (event.scope.type === "device") return event.scope.deviceId === subscription?.deviceId;
  if (event.scope.type === "book") return true;

  return !subscription || event.scope.lineId === subscription.lineId;
}

function eventScope(kind: EventKind, data: Record<string, unknown>, scope?: EventScope): EventScope {
  if (kind === "deconstruct") {
    if (scope && scope.type !== "global") throw new Error("拆书通知需要全局范围");
    return { type: "global" };
  }
  if (kind === "line" || kind === "trash" || kind === "series") {
    if (scope?.type !== "book") {
      throw new Error(
        kind === "trash"
          ? "回收站公共通知需要书级范围"
          : kind === "series"
            ? "系列公共通知需要书级范围"
            : "剧情线公共通知需要书级范围",
      );
    }
    return scope;
  }
  if (kind === "presence") {
    if (scope?.type !== "device" || !scope.deviceId) throw new Error("设备通知需要指定目标设备");
    return scope;
  }
  if (scope && scope.type !== "line") throw new Error("内容通知需要剧情线范围");
  return scope ?? { type: "line", lineId: typeof data.lineId === "string" ? data.lineId : MAIN_LINE };
}

function retainRecentEvents(now: number): void {
  if (events.length <= MIN_RETAINED_EVENTS) return;
  const cutoff = now - MIN_RETENTION_MS;
  let firstKept = 0;
  const limit = events.length - MIN_RETAINED_EVENTS;
  while (firstKept < limit && events[firstKept]!.atMs < cutoff) {
    firstKept += 1;
  }
  if (firstKept > 0) events.splice(0, firstKept);
}

export function publish(bookId: string, kind: LineEventKind, data?: Record<string, unknown>, scope?: LineScope): AppEvent;
export function publish(bookId: string, kind: BookScopedEventKind, data: Record<string, unknown>, scope: BookScope): AppEvent;
export function publish(bookId: string, kind: "presence", data: Record<string, unknown>, scope: DeviceScope): AppEvent;
export function publish(bookId: string, kind: GlobalScopedEventKind, data?: Record<string, unknown>, scope?: GlobalScope): AppEvent;
export function publish(bookId: string, kind: EventKind, data: Record<string, unknown> = {}, scope?: EventScope): AppEvent {
  if (kind === "line" || kind === "presence") invalidateRequestCache("effLine:");
  const tenantId = currentTenantId();
  const audience = eventScope(kind, data, scope);
  const channelBookId = audience.type === "global" ? DECONSTRUCT_CHANNEL : bookId;
  const now = Date.now();
  seq += 1;
  const event: AppEvent = { seq, bookId: channelBookId, kind, scope: audience, data, at: new Date(now).toISOString() };
  const record: StoredEvent = { tenantId, atMs: now, event };
  events.push(record);
  retainRecentEvents(now);
  for (const entry of listeners) {
    if (!isVisible(record, entry.tenantId, entry.bookId, entry.subscription)) continue;
    try {
      runWithTenant(entry.tenantId, () => entry.listener(event));
    } catch (error) {

      console.error("[events] 推送失败", error);
    }
  }
  for (const listener of persistentListeners) {
    try {
      runWithTenant(tenantId, () => listener(event));
    } catch (error) {
      console.error("[events] 持久监听失败", error);
    }
  }
  return event;
}

export function currentSeq(): number {
  return seq;
}

export function eventsSince(bookId: string, since: number, subscription?: EventSubscription): AppEvent[] | null {
  if (!Number.isSafeInteger(since) || since < 0 || since > seq) return null;
  const tenantId = currentTenantId();
  retainRecentEvents(Date.now());
  if (events.length === 0) return since === seq ? [] : null;
  if (since + 1 < events[0]!.event.seq) return null;
  return events
    .filter((record) => record.event.seq > since && isVisible(record, tenantId, bookId, subscription))
    .map((record) => record.event);
}

export function subscribe(bookId: string, listener: Listener, subscription?: EventSubscription): () => void {
  const entry = { tenantId: currentTenantId(), bookId, listener, subscription };
  listeners.add(entry);
  return () => {
    listeners.delete(entry);
  };
}

const persistentListeners = new Set<(event: AppEvent) => void>();

export function subscribePersistent(listener: (event: AppEvent) => void): () => void {
  persistentListeners.add(listener);
  return () => {
    persistentListeners.delete(listener);
  };
}
