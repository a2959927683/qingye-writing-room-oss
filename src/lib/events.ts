import { createContext, createElement, useContext, useEffect, useRef, type ReactNode } from "react";
import type { BookEvent } from "../../shared/book-events";
import { getDeviceId, invalidateApiCache, notifyUnauthorized } from "./api";

export type { BookEvent } from "../../shared/book-events";

interface Subscriber {
  onEvent: (event: BookEvent) => void;
  onResync: () => void;
}
interface UseBookEventsOptions extends Subscriber {
  bookId: string;
  lineId?: string;
  enabled?: boolean;
}

const ActiveLine = createContext<{ bookId: string; lineId: string } | null>(null);
const connections = new Map<string, { listeners: Set<Subscriber>; close: () => void }>();

export function closeAllBookEvents(): void {
  for (const conn of connections.values()) conn.close();
  connections.clear();
}

async function checkSessionExpired(): Promise<boolean> {
  try {
    const res = await fetch("/api/auth/me", { credentials: "same-origin" });
    if (res.status === 401) return true;
    if (!res.ok) return false;
    const data = (await res.json()) as { authEnabled?: boolean; user?: unknown };
    return Boolean(data.authEnabled && !data.user);
  } catch {
    return false;
  }
}

export function BookEventLine({ bookId, lineId, children }: { bookId: string; lineId: string; children: ReactNode }) {
  return createElement(ActiveLine.Provider, { value: { bookId, lineId } }, children);
}

export function bookEventIsVisible(event: BookEvent, bookId: string, lineId: string, deviceId: string): boolean {
  if (event.bookId !== bookId) return false;
  if (event.scope?.type === "device") return event.scope.deviceId === deviceId;
  if (event.scope?.type === "book") return true;
  if (event.scope?.type === "line") return event.scope.lineId === lineId;

  return event.scope === undefined && event.kind !== "presence" && event.kind !== "line" &&
    (event.data?.lineId ?? "main") === lineId;
}

function connectBook(bookId: string, lineId: string, deviceId: string) {
  const listeners = new Set<Subscriber>();
  let closed = false;
  let source: EventSource | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 800;
  let lastSeq = -1;
  let epoch: string | undefined;

  function connect() {
    if (closed || source) return;
    const query = new URLSearchParams({ line: lineId, device: deviceId });
    if (lastSeq >= 0) query.set("since", String(lastSeq));
    if (epoch) query.set("epoch", epoch);
    const stream = new EventSource(`/api/books/${encodeURIComponent(bookId)}/events?${query}`);
    source = stream;
    stream.addEventListener("update", (raw) => {
      if (stream !== source) return;
      let payload: { type?: string; event?: BookEvent; seq?: number; epoch?: string };
      try {
        payload = JSON.parse((raw as Event & { data: string }).data) as typeof payload;
      } catch {
        return;
      }
      if (!payload || typeof payload !== "object") return;
      retryDelay = 800;
      if (payload.type === "ready" || payload.type === "resync") {
        epoch = payload.epoch;
        if (Number.isSafeInteger(payload.seq) && typeof payload.seq === "number" && payload.seq >= 0) lastSeq = payload.seq;
        if (payload.type === "resync") {
          invalidateApiCache(`/api/books/${encodeURIComponent(bookId)}`);
          for (const listener of listeners) listener.onResync();
        }
      } else if (payload.event && Number.isSafeInteger(payload.event.seq) && payload.event.seq > lastSeq &&
                 bookEventIsVisible(payload.event, bookId, lineId, deviceId)) {
        lastSeq = payload.event.seq;
        invalidateApiCache(`/api/books/${encodeURIComponent(bookId)}`);
        for (const listener of listeners) listener.onEvent(payload.event);
      }
    });
    stream.addEventListener("ping", () => { retryDelay = 800; });
    stream.onerror = () => {
      if (stream !== source || closed) return;
      stream.close();
      source = null;
      void checkSessionExpired().then((expired) => {
        if (closed || source) return;
        if (expired) {
          notifyUnauthorized();
          return;
        }
        retry = setTimeout(connect, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 10_000);
      });
    };
  }
  type EventTargetLike = {
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
    visibilityState?: string;
  };
  const win = globalThis as unknown as EventTargetLike & { document?: EventTargetLike };
  const doc = win.document;

  const reconnectNow = () => {
    if (closed || source) return;
    clearTimeout(retry);
    retryDelay = 800;
    connect();
  };
  const onVisible = () => {
    if (doc?.visibilityState === "visible") reconnectNow();
  };
  win.addEventListener?.("online", reconnectNow);
  doc?.addEventListener?.("visibilitychange", onVisible);

  connect();
  return {
    listeners,
    close() {
      closed = true;
      clearTimeout(retry);
      win.removeEventListener?.("online", reconnectNow);
      doc?.removeEventListener?.("visibilitychange", onVisible);
      source?.close();
    },
  };
}

export function useBookEvents({ bookId, lineId, enabled = true, onEvent, onResync }: UseBookEventsOptions): void {
  const activeLine = useContext(ActiveLine);
  const subscriptionLine = lineId ?? (activeLine?.bookId === bookId ? activeLine.lineId : "main");
  const latest = useRef({ onEvent, onResync });
  useEffect(() => { latest.current = { onEvent, onResync }; }, [onEvent, onResync]);

  useEffect(() => {
    if (!enabled) return;
    const deviceId = getDeviceId();
    const key = JSON.stringify([bookId, subscriptionLine, deviceId]);

    const connection = connections.get(key) ?? connectBook(bookId, subscriptionLine, deviceId);
    connections.set(key, connection);
    const listener: Subscriber = {
      onEvent: (event) => latest.current.onEvent(event),
      onResync: () => latest.current.onResync(),
    };
    connection.listeners.add(listener);
    return () => {
      connection.listeners.delete(listener);
      if (!connection.listeners.size) {
        connections.delete(key);
        connection.close();
      }
    };
  }, [bookId, enabled, subscriptionLine]);
}
